'use strict';
// Local-only experiment. Verification is injected, never uses production config.
// User-facing calls must use connectForToken, not trusted internal connect.
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {openExperimentalStore}=require('./experimental-organization-store');
const {preview}=require('./tenant-migration-preview');
const identity=require('../workflow/identity');
const {isDeepStrictEqual}=require('node:util');
const ID=/^(?:first|org_[a-f0-9]{32})$/;
const TOKEN=/^([0-9]{5,15}):[a-zA-Z0-9_-]{20,128}$/;
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
function seal(key,org,bot,revision,kind,value){
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(JSON.stringify([org,bot,revision,kind])));
 const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return {v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function unseal(key,org,bot,revision,kind,box){
 try{if(!box||box.v!==1)throw Error();const iv=Buffer.from(box.iv,'base64'),tag=Buffer.from(box.tag,'base64');if(iv.length!==12||tag.length!==16)throw Error();const c=crypto.createDecipheriv('aes-256-gcm',key,iv);c.setAAD(Buffer.from(JSON.stringify([org,bot,revision,kind])));c.setAuthTag(tag);return Buffer.concat([c.update(Buffer.from(box.data,'base64')),c.final()]).toString('utf8');}catch(_){throw Error('bot_credentials_unavailable');}
}
function openExperimentalBots({databaseUrl,key,verify}){
 if(!Buffer.isBuffer(key)||key.length!==32||typeof verify!=='function')throw Error('invalid_test_configuration');
 // Reuse the hard local-address/database-name guard before opening our pool.
 const guard=openExperimentalStore(databaseUrl),pool=new Pool({connectionString:databaseUrl,max:4,connectionTimeoutMillis:10000});
 const ready=(async()=>{await guard.ready;await pool.query(`CREATE TABLE IF NOT EXISTS crm_org_experiment.bots (
  organization_id text PRIMARY KEY REFERENCES crm_org_experiment.organizations(id),
  bot_id text UNIQUE NOT NULL, route_id text UNIQUE NOT NULL, secret_hash text UNIQUE NOT NULL,
  revision integer NOT NULL CHECK(revision>0), token_box jsonb NOT NULL, secret_box jsonb NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS crm_org_experiment.webhook_attempts (
   organization_id text PRIMARY KEY REFERENCES crm_org_experiment.organizations(id), operation_id text UNIQUE NOT NULL,
   bot_revision integer NOT NULL, bot_route text NOT NULL, target_hash text NOT NULL,
   status text NOT NULL CHECK(status IN ('pending','confirmed','failed','unknown')),
   started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz)`);
 })();
 async function connectInternal(orgId,token,sessionToken){
  await ready;if(!ID.test(orgId)||typeof token!=='string')throw Error('invalid_bot');const match=TOKEN.exec(token);if(!match)throw Error('invalid_bot');
  let info;try{info=await verify(token);}catch(_){throw Error('bot_verification_failed');}
  if(!info||info.is_bot!==true||String(info.id)!==match[1])throw Error('bot_verification_failed');
  const c=await pool.connect();try{
   await c.query('BEGIN');const org=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[orgId]);if(org.rowCount!==1)throw Error('organization_not_found');
   const state=org.rows[0].payload;let actor;
   if(sessionToken!==undefined){
    const same=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[orgId,JSON.stringify(state)]);if(!same.rows[0].same)throw Error('roundtrip_mismatch');
    actor=identity.resolve(state,sessionToken);if(!actor)throw Error('unauthorized');if(actor.role!=='manager')throw Error('forbidden');
   }
   // Do not reconnect while a send is in flight or its outcome has not been
   // explicitly reviewed. Never treat an unknown outcome as a failed send.
   if(Object.values(org.rows[0].payload.sends||{}).some(x=>x?.status==='pending'||(x?.status==='unknown'&&!x.reviewedAt)))throw Error('bot_send_pending');
   const existing=await c.query('SELECT bot_id,revision,token_box,secret_box FROM crm_org_experiment.bots WHERE organization_id=$1 FOR UPDATE',[orgId]);
   const activation=await c.query('SELECT status FROM crm_org_experiment.webhook_attempts WHERE organization_id=$1 FOR UPDATE',[orgId]);
   if(['pending','unknown'].includes(activation.rows[0]?.status))throw Error('webhook_result_unresolved');
   // A confirmed webhook needs a coordinated cutover; blindly changing the
   // registry would strand the previous route. Keep the live mapping intact.
   if(sessionToken!==undefined&&existing.rowCount&&activation.rows[0]?.status==='confirmed')throw Error('webhook_cutover_required');
   if(existing.rowCount){const row=existing.rows[0];unseal(key,orgId,row.bot_id,row.revision,'token',row.token_box);unseal(key,orgId,row.bot_id,row.revision,'secret',row.secret_box);}
   const revision=(existing.rows[0]?.revision||0)+1,route=crypto.randomBytes(24).toString('base64url'),secret=crypto.randomBytes(32).toString('base64url');
   const tokenBox=seal(key,orgId,match[1],revision,'token',token),secretBox=seal(key,orgId,match[1],revision,'secret',secret);
   await c.query(`INSERT INTO crm_org_experiment.bots(organization_id,bot_id,route_id,secret_hash,revision,token_box,secret_box)
    VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) ON CONFLICT (organization_id) DO UPDATE SET bot_id=EXCLUDED.bot_id,route_id=EXCLUDED.route_id,secret_hash=EXCLUDED.secret_hash,revision=EXCLUDED.revision,token_box=EXCLUDED.token_box,secret_box=EXCLUDED.secret_box`,[orgId,match[1],route,digest(secret),revision,JSON.stringify(tokenBox),JSON.stringify(secretBox)]);
   if(actor){
    identity.audit(state,actor,'experimental_bot_connected','integration','telegram');preview(state);
    const saved=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[orgId,JSON.stringify(state)]);
    if(!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('roundtrip_mismatch');
   }
   await c.query('COMMIT');return {route,secret,revision};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});if(e.code==='23505')throw Error('bot_already_connected');throw e;}finally{c.release();}
 }
 const connect=(orgId,token)=>connectInternal(orgId,token,undefined);
 async function connectForToken(sessionToken,token){
  // Fail before verification for non-managers; recheck under the organization
  // lock after verification in case logout or a role change races the request.
  await guard.transactByToken(sessionToken,(_s,u)=>{if(u.role!=='manager')throw Error('forbidden');});
  const orgId=await guard.organizationForToken(sessionToken);
  await connectInternal(orgId,token,sessionToken);return {connected:true};
 }
 // Return only connection state, never the route, credential, secret or bot ID.
 async function statusForToken(sessionToken){
  await ready;const id=await guard.organizationForToken(sessionToken),c=await pool.connect();try{
   await c.query('BEGIN');const org=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[id]);if(org.rowCount!==1)throw Error('unauthorized');
   const actor=identity.resolve(org.rows[0].payload,sessionToken);if(!actor)throw Error('unauthorized');if(actor.role!=='manager')throw Error('forbidden');
   const bot=await c.query('SELECT revision,route_id FROM crm_org_experiment.bots WHERE organization_id=$1 FOR UPDATE',[id]);
   const attempt=await c.query('SELECT status,bot_revision,bot_route FROM crm_org_experiment.webhook_attempts WHERE organization_id=$1 FOR UPDATE',[id]);
   const record=attempt.rows[0],active=bot.rows[0];const status=active&&record&&record.bot_revision===active.revision&&record.bot_route===active.route_id?record.status:'not_configured';
   await c.query('COMMIT');return {connected:!!active,webhookStatus:status};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 // Reserve a webhook change BEFORE any external request. This local experiment
 // does not perform the request and never exposes credentials over HTTP.
 async function beginWebhookForToken(sessionToken,baseUrl,confirmed){
  await ready;if(confirmed!==true)throw Error('confirmation_required');
  let base;try{base=new URL(baseUrl);}catch(_){throw Error('invalid_base_url');}
  if(base.protocol!=='https:'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw Error('invalid_base_url');
  await guard.transactByToken(sessionToken,(_s,u)=>{if(u.role!=='manager')throw Error('forbidden');});
  const orgId=await guard.organizationForToken(sessionToken),c=await pool.connect();try{
   await c.query('BEGIN');const org=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[orgId]);if(org.rowCount!==1)throw Error('organization_not_found');
   const state=org.rows[0].payload,same=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[orgId,JSON.stringify(state)]);if(!same.rows[0].same)throw Error('roundtrip_mismatch');
   const actor=identity.resolve(state,sessionToken);if(!actor)throw Error('unauthorized');if(actor.role!=='manager')throw Error('forbidden');
   if(Object.values(state.sends||{}).some(x=>x?.status==='pending'||(x?.status==='unknown'&&!x.reviewedAt)))throw Error('bot_send_pending');
   const found=await c.query('SELECT * FROM crm_org_experiment.bots WHERE organization_id=$1 FOR UPDATE',[orgId]);if(found.rowCount!==1)throw Error('bot_not_connected');const bot=found.rows[0];
   const attempt=await c.query('SELECT * FROM crm_org_experiment.webhook_attempts WHERE organization_id=$1 FOR UPDATE',[orgId]);
   if(['pending','unknown'].includes(attempt.rows[0]?.status))throw Error('webhook_result_unresolved');
   const target=base.origin+'/api/telegram/webhook/'+bot.route_id,targetHash=digest(target),old=attempt.rows[0];
   if(old?.status==='confirmed'&&old.bot_revision===bot.revision&&old.bot_route===bot.route_id&&old.target_hash===targetHash){await c.query('COMMIT');return {status:'already_confirmed'};}
   const operationId=crypto.randomBytes(32).toString('base64url');
   const token=unseal(key,orgId,bot.bot_id,bot.revision,'token',bot.token_box),secret=unseal(key,orgId,bot.bot_id,bot.revision,'secret',bot.secret_box);
   await c.query(`INSERT INTO crm_org_experiment.webhook_attempts(organization_id,operation_id,bot_revision,bot_route,target_hash,status,started_at,finished_at)
    VALUES($1,$2,$3,$4,$5,'pending',now(),NULL) ON CONFLICT(organization_id) DO UPDATE SET operation_id=EXCLUDED.operation_id,bot_revision=EXCLUDED.bot_revision,bot_route=EXCLUDED.bot_route,target_hash=EXCLUDED.target_hash,status='pending',started_at=now(),finished_at=NULL`,[orgId,operationId,bot.revision,bot.route_id,targetHash]);
   identity.audit(state,actor,'experimental_webhook_requested','integration','telegram');preview(state);
   const saved=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[orgId,JSON.stringify(state)]);if(!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('roundtrip_mismatch');
   await c.query('COMMIT');return {status:'pending',organizationId:orgId,operationId,revision:bot.revision,route:bot.route_id,target,targetHash,token,secret};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 // Only the trusted simulator may report a result; timeouts must be 'unknown'.
 // This call does not require the initiator's session to remain active.
 async function finishWebhook(attempt,outcome){
  await ready;if(!attempt||!ID.test(attempt.organizationId)||!/^[A-Za-z0-9_-]{43}$/.test(attempt.operationId||'')||!Number.isSafeInteger(attempt.revision)||!/^[A-Za-z0-9_-]{32}$/.test(attempt.route||'')||!/^[a-f0-9]{64}$/.test(attempt.targetHash||'')||!['confirmed','failed','unknown'].includes(outcome))throw Error('invalid_webhook_result');
  const c=await pool.connect();try{
   await c.query('BEGIN');const org=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[attempt.organizationId]);if(org.rowCount!==1)throw Error('organization_not_found');
   const state=org.rows[0].payload,same=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[attempt.organizationId,JSON.stringify(state)]);if(!same.rows[0].same)throw Error('roundtrip_mismatch');
   const bot=await c.query('SELECT 1 FROM crm_org_experiment.bots WHERE organization_id=$1 AND revision=$2 AND route_id=$3 FOR UPDATE',[attempt.organizationId,attempt.revision,attempt.route]);
   const row=await c.query('SELECT 1 FROM crm_org_experiment.webhook_attempts WHERE organization_id=$1 AND operation_id=$2 AND bot_revision=$3 AND bot_route=$4 AND target_hash=$5 AND status=$6 FOR UPDATE',[attempt.organizationId,attempt.operationId,attempt.revision,attempt.route,attempt.targetHash,'pending']);
   if(!bot.rowCount||!row.rowCount){await c.query('COMMIT');return false;}
   await c.query('UPDATE crm_org_experiment.webhook_attempts SET status=$2,finished_at=now() WHERE organization_id=$1',[attempt.organizationId,outcome]);
   identity.audit(state,{id:'system',name:'Система'},'experimental_webhook_'+outcome,'integration','telegram');preview(state);
   const saved=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[attempt.organizationId,JSON.stringify(state)]);if(!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('roundtrip_mismatch');
   await c.query('COMMIT');return true;
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 async function route(routeId,secret){
  await ready;if(typeof routeId!=='string'||!/^[a-zA-Z0-9_-]{32}$/.test(routeId)||typeof secret!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(secret))return null;
  const r=await pool.query('SELECT organization_id,bot_id,revision,secret_hash,secret_box FROM crm_org_experiment.bots WHERE route_id=$1',[routeId]);if(r.rowCount!==1)return null;
  const x=r.rows[0],expected=Buffer.from(x.secret_hash,'hex'),actual=Buffer.from(digest(secret),'hex');if(expected.length!==actual.length||!crypto.timingSafeEqual(expected,actual))return null;
  const stored=unseal(key,x.organization_id,x.bot_id,x.revision,'secret',x.secret_box),a=Buffer.from(stored),b=Buffer.from(secret);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return null;
  // Lookup is NOT an authorization to commit a webhook update: reconnects can
  // race this read. A future handler must recheck the revision under lock.
  return {organizationId:x.organization_id,botId:x.bot_id,revision:x.revision};
 }
 // Internal operation only. Never send these credentials to an API client.
 async function credentials(orgId){
  await ready;if(!ID.test(orgId))throw Error('invalid_bot');const r=await pool.query('SELECT * FROM crm_org_experiment.bots WHERE organization_id=$1',[orgId]);if(r.rowCount!==1)return null;
  const row=r.rows[0];return {token:unseal(key,orgId,row.bot_id,row.revision,'token',row.token_box),secret:unseal(key,orgId,row.bot_id,row.revision,'secret',row.secret_box),route:row.route_id,revision:row.revision};
 }
 return {ready,connect,connectForToken,statusForToken,beginWebhookForToken,finishWebhook,route,credentials,close:async()=>{await pool.end();await guard.close();}};
}
module.exports={openExperimentalBots};
