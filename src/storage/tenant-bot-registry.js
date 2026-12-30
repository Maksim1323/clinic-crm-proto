'use strict';
// Tenant-specific Telegram Bot API registry. Schema setup is explicit; this
// module never runs DDL and never writes clinic IDs received from webhook data.
const crypto=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const identity=require('../workflow/identity');
const {verifyTelegramBot}=require('../integrations/telegram-bot-verification');
const {createTelegram}=require('../integrations/telegram');
const botCrypto=require('./tenant-bot-crypto');
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const ORG=/^org_[a-f0-9]{32}$/;
const ROUTE=/^[A-Za-z0-9_-]{43}$/;
const SECRET=/^[A-Za-z0-9_-]{1,256}$/;
const CHECK_ORG='org_'+'0'.repeat(32),CHECK_BOT='99999',CHECK_TOKEN=CHECK_BOT+':'+'c'.repeat(32);
const OPERATION_GRACE_MS=60_000,ROUTE_GRACE_MINUTES=10;
function checkKey(key,box){try{if(botCrypto.unseal(key,CHECK_ORG,CHECK_BOT,1,box)!==CHECK_TOKEN)throw Error();}catch(_){throw Error('bot_encryption_key_mismatch');}}
async function transaction(pool,fn){
 const c=await pool.connect();try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
function baseOrigin(value){
 if(typeof value!=='string'||!value||value!==value.trim())throw Error('webhook_base_url_required');
 let parsed;try{parsed=new URL(value);}catch(_){throw Error('invalid_webhook_base_url');}
 if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)throw Error('invalid_webhook_base_url');
 return parsed.origin;
}
function makeTarget(base,route){return base+'/api/telegram/webhook/'+route;}
function routeId(){return crypto.randomBytes(32).toString('base64url');}
function operationId(){return crypto.randomBytes(32).toString('base64url');}
function secretValue(){return crypto.randomBytes(32).toString('base64url');}
function validSecretHash(secret,stored){
 if(typeof secret!=='string'||!SECRET.test(secret)||typeof stored!=='string'||!/^[a-f0-9]{64}$/.test(stored))return false;
 const expected=Buffer.from(stored,'hex'),received=Buffer.from(botCrypto.hashWebhookSecret(secret),'hex');
 return expected.length===received.length&&crypto.timingSafeEqual(expected,received);
}
async function initializeBotSchema(pool,key){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('bot_encryption_key_required');key=Buffer.from(key);
 return transaction(pool,async c=>{
  await c.query('SELECT pg_advisory_xact_lock(735812761)');
  const v=await c.query('SELECT version FROM crm_tenant.schema_version WHERE id=1 FOR UPDATE');if(v.rowCount!==1||v.rows[0].version!==1)throw Error('unsupported_tenant_schema');
  const found=await c.query("SELECT to_regclass('crm_tenant.bots') AS bots,to_regclass('crm_tenant.bot_schema_version') AS version_table");
  if(found.rowCount!==1)throw Error('unsupported_bot_schema');const f=found.rows[0];
  if(!f.bots&&!f.version_table){
   await c.query('CREATE TABLE crm_tenant.bot_schema_version (id integer PRIMARY KEY CHECK(id=1),version integer NOT NULL,key_check jsonb NOT NULL)');
   await c.query("CREATE TABLE crm_tenant.bots (organization_id text PRIMARY KEY REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,bot_id text NOT NULL UNIQUE CHECK(bot_id ~ '^[0-9]{5,15}$'),revision integer NOT NULL CHECK(revision>0),token_box jsonb,previous_webhook_present boolean NOT NULL DEFAULT false,status text NOT NULL CHECK(status IN ('staged','pending','unknown','active','disabled')),operation_id text,operation_kind text CHECK(operation_kind IN ('connect','rotate','disable')),operation_started_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,bot_id),CHECK((status='disabled' AND token_box IS NULL) OR (status<>'disabled' AND token_box IS NOT NULL)))");
   await c.query("CREATE TABLE crm_tenant.bot_ownership (bot_id text PRIMARY KEY CHECK(bot_id ~ '^[0-9]{5,15}$'),organization_id text NOT NULL REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,first_seen_at timestamptz NOT NULL DEFAULT now())");
   await c.query("CREATE TABLE crm_tenant.bot_routes (route_id text PRIMARY KEY CHECK(route_id ~ '^[A-Za-z0-9_-]{43}$'),organization_id text NOT NULL,bot_id text NOT NULL,revision integer NOT NULL CHECK(revision>0),target_url text NOT NULL UNIQUE,secret_box jsonb NOT NULL,secret_hash text NOT NULL UNIQUE CHECK(secret_hash ~ '^[a-f0-9]{64}$'),status text NOT NULL CHECK(status IN ('pending','active','retiring')),operation_id text,expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY (organization_id,bot_id) REFERENCES crm_tenant.bots(organization_id,bot_id) ON DELETE CASCADE)");
   await c.query("CREATE UNIQUE INDEX bot_routes_one_pending_per_bot ON crm_tenant.bot_routes(bot_id) WHERE status='pending'");
   await c.query("CREATE UNIQUE INDEX bot_routes_one_active_per_bot ON crm_tenant.bot_routes(bot_id) WHERE status='active'");
   await c.query('CREATE INDEX bot_routes_organization_bot_idx ON crm_tenant.bot_routes(organization_id,bot_id)');
   await c.query('CREATE TABLE crm_tenant.bot_updates (bot_id text NOT NULL CHECK(bot_id ~ \'^[0-9]{5,15}$\'),update_id bigint NOT NULL CHECK(update_id>=0),received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(bot_id,update_id))');
   const check=botCrypto.seal(key,CHECK_ORG,CHECK_BOT,1,CHECK_TOKEN);
   await c.query('INSERT INTO crm_tenant.bot_schema_version(id,version,key_check) VALUES(1,2,$1::jsonb)',[JSON.stringify(check)]);
   return {version:2,created:true};
  }
  if(!f.bots||!f.version_table)throw Error('unsupported_bot_schema');
  const version=await c.query('SELECT version,key_check FROM crm_tenant.bot_schema_version WHERE id=1 FOR UPDATE');
  if(version.rowCount!==1)throw Error('unsupported_bot_schema');checkKey(key,version.rows[0].key_check);
  if(version.rows[0].version===1){
   await c.query("ALTER TABLE crm_tenant.bots ADD COLUMN status text NOT NULL DEFAULT 'staged' CHECK(status IN ('staged','pending','unknown','active','disabled'))");
   await c.query('ALTER TABLE crm_tenant.bots ADD COLUMN operation_id text');
   await c.query("ALTER TABLE crm_tenant.bots ADD COLUMN operation_kind text CHECK(operation_kind IN ('connect','rotate','disable'))");
   await c.query('ALTER TABLE crm_tenant.bots ADD COLUMN operation_started_at timestamptz');
   await c.query('ALTER TABLE crm_tenant.bots ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now()');
   await c.query('ALTER TABLE crm_tenant.bots ALTER COLUMN token_box DROP NOT NULL');
   await c.query('ALTER TABLE crm_tenant.bots ADD CONSTRAINT tenant_bots_org_bot_unique UNIQUE(organization_id,bot_id)');
   await c.query("ALTER TABLE crm_tenant.bots ADD CONSTRAINT tenant_bots_disabled_token_check CHECK((status='disabled' AND token_box IS NULL) OR (status<>'disabled' AND token_box IS NOT NULL))");
   await c.query("CREATE TABLE crm_tenant.bot_ownership (bot_id text PRIMARY KEY CHECK(bot_id ~ '^[0-9]{5,15}$'),organization_id text NOT NULL REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,first_seen_at timestamptz NOT NULL DEFAULT now())");
   await c.query('INSERT INTO crm_tenant.bot_ownership(bot_id,organization_id) SELECT bot_id,organization_id FROM crm_tenant.bots');
   await c.query("CREATE TABLE crm_tenant.bot_routes (route_id text PRIMARY KEY CHECK(route_id ~ '^[A-Za-z0-9_-]{43}$'),organization_id text NOT NULL,bot_id text NOT NULL,revision integer NOT NULL CHECK(revision>0),target_url text NOT NULL UNIQUE,secret_box jsonb NOT NULL,secret_hash text NOT NULL UNIQUE CHECK(secret_hash ~ '^[a-f0-9]{64}$'),status text NOT NULL CHECK(status IN ('pending','active','retiring')),operation_id text,expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY (organization_id,bot_id) REFERENCES crm_tenant.bots(organization_id,bot_id) ON DELETE CASCADE)");
   await c.query("CREATE UNIQUE INDEX bot_routes_one_pending_per_bot ON crm_tenant.bot_routes(bot_id) WHERE status='pending'");
   await c.query("CREATE UNIQUE INDEX bot_routes_one_active_per_bot ON crm_tenant.bot_routes(bot_id) WHERE status='active'");
   await c.query('CREATE INDEX bot_routes_organization_bot_idx ON crm_tenant.bot_routes(organization_id,bot_id)');
   await c.query('CREATE TABLE crm_tenant.bot_updates (bot_id text NOT NULL CHECK(bot_id ~ \'^[0-9]{5,15}$\'),update_id bigint NOT NULL CHECK(update_id>=0),received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(bot_id,update_id))');
   await c.query('UPDATE crm_tenant.bot_schema_version SET version=2 WHERE id=1');
  }else if(version.rows[0].version!==2)throw Error('unsupported_bot_schema');
  const tables=await c.query("SELECT to_regclass('crm_tenant.bot_ownership') AS ownership,to_regclass('crm_tenant.bot_routes') AS routes,to_regclass('crm_tenant.bot_updates') AS updates");
  if(tables.rowCount!==1||!tables.rows[0].ownership||!tables.rows[0].routes||!tables.rows[0].updates)throw Error('unsupported_bot_schema');
  return {version:2,created:false};
 });
}
function createTenantBotRegistry({pool,key,external,webhookBaseUrl}){
 if(!pool||typeof pool.query!=='function'||typeof pool.connect!=='function'||!Buffer.isBuffer(key)||key.length!==32||typeof external!=='function')throw Error('invalid_bot_configuration');
 key=Buffer.from(key);let keyCheck=null;
 async function ensureKey(){
  if(!keyCheck){const pending=(async()=>{
   const r=await pool.query('SELECT version,key_check FROM crm_tenant.bot_schema_version WHERE id=1');if(r.rowCount!==1||r.rows[0].version!==2)throw Error('unsupported_bot_schema');checkKey(key,r.rows[0].key_check);
   const tables=await pool.query("SELECT to_regclass('crm_tenant.bot_ownership') AS ownership,to_regclass('crm_tenant.bot_routes') AS routes,to_regclass('crm_tenant.bot_updates') AS updates");
   if(tables.rowCount!==1||!tables.rows[0].ownership||!tables.rows[0].routes||!tables.rows[0].updates)throw Error('unsupported_bot_schema');
   await pool.query('SELECT organization_id,bot_id,revision,token_box,status,operation_id,operation_kind,operation_started_at FROM crm_tenant.bots LIMIT 0');
   await pool.query('SELECT route_id,organization_id,bot_id,revision,target_url,secret_box,secret_hash,status,operation_id,expires_at FROM crm_tenant.bot_routes LIMIT 0');
   await pool.query('SELECT bot_id,update_id FROM crm_tenant.bot_updates LIMIT 0');
   await pool.query('SELECT bot_id,organization_id FROM crm_tenant.bot_ownership LIMIT 0');
  })();keyCheck=pending.catch(e=>{keyCheck=null;throw e;});}
  return keyCheck;
 }
 function configuredBase(){return baseOrigin(webhookBaseUrl);}
 async function sessionReference(token){
  if(typeof token!=='string'||!TOKEN.test(token))throw Error('unauthorized');
  const result=await pool.query('SELECT organization_id,user_id FROM crm_tenant.sessions WHERE token_hash=$1',[identity.hash(token)]);
  if(result.rowCount!==1)throw Error('unauthorized');return result.rows[0];
 }
 async function lockedManager(ref,token,fn){
  return transaction(pool,async c=>{
   const result=await c.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[ref.organization_id]);if(result.rowCount!==1)throw Error('unauthorized');
   const state=result.rows[0].payload,exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[ref.organization_id,JSON.stringify(state)]);
   if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   const actor=identity.resolve(state,token);if(!actor||actor.id!==ref.user_id)throw Error('unauthorized');if(actor.role!=='manager')throw Error('forbidden');
   return fn(c,state,actor);
  });
 }
 async function selectBot(c,organizationId,{forUpdate=true}={}){
  return c.query('SELECT organization_id,bot_id,revision,token_box,previous_webhook_present,status,operation_id,operation_kind,operation_started_at FROM crm_tenant.bots WHERE organization_id=$1'+(forUpdate?' FOR UPDATE':''),[organizationId]);
 }
 async function selectRoutes(c,organizationId,botId,{forUpdate=false}={}){
  return c.query('SELECT route_id,target_url,revision,secret_box,secret_hash,status,operation_id,expires_at FROM crm_tenant.bot_routes WHERE organization_id=$1 AND bot_id=$2 ORDER BY created_at'+(forUpdate?' FOR UPDATE':''),[organizationId,botId]);
 }
 async function saveOrganization(c,organizationId,state){
  const saved=await c.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[organizationId,JSON.stringify(state)]);
  if(saved.rowCount!==1||!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('tenant_roundtrip_mismatch');
 }
 async function managerSnapshot(sessionToken){
  await ensureKey();const ref=await sessionReference(sessionToken);
  const value=await lockedManager(ref,sessionToken,async c=>{
   const r=await selectBot(c,ref.organization_id);if(!r.rowCount)return {bot:null,routes:[]};
   const bot=r.rows[0],routes=await selectRoutes(c,ref.organization_id,bot.bot_id);return {bot,routes:routes.rows};
  });return {...value,organizationId:ref.organization_id,reference:ref};
 }
 async function inspectWebhook(token){
  let result;try{result=await createTelegram(external,token).getWebhookInfo();}catch(_){throw Error('webhook_inspection_failed');}
  if(result?.ok!==true||typeof result.result?.url!=='string'||result.result.url.length>4096)throw Error('webhook_inspection_failed');
  return result.result.url;
 }
 function checkExistingUrl(url,routes,replaceExistingWebhook){
  if(!url)return false;const known=new Set(routes.map(route=>route.target_url));
  if(known.has(url))return true;if(replaceExistingWebhook===true)return true;throw Error('webhook_already_configured');
 }
 function currentOperation(row){
  if(!row||!['pending','unknown'].includes(row.status))return false;
  if(!['connect','rotate','disable'].includes(row.operation_kind)||typeof row.operation_id!=='string')throw Error('unsupported_bot_schema');
  return true;
 }
 function recentOperation(row){const timestamp=row.operation_started_at instanceof Date?row.operation_started_at.getTime():Date.parse(row.operation_started_at);return Number.isFinite(timestamp)&&Date.now()-timestamp<OPERATION_GRACE_MS;}
 function assertNoAiSend(state){if(Array.isArray(state.jobs)&&state.jobs.some(job=>job?.stage==='sending'))throw Error('bot_send_pending');}
 async function reserveConnect(ref,sessionToken,{botId,botToken,url,secret,previousWebhookPresent,kind}){
  const op=operationId(),route=routeId();
  let value;try{value=await lockedManager(ref,sessionToken,async(c,state,actor)=>{
   assertNoAiSend(state);
   const existingResult=await selectBot(c,ref.organization_id),existing=existingResult.rows[0];
   if(existing&&['pending','unknown'].includes(existing.status))throw Error('webhook_result_unresolved');
   if(existing?.status==='active'&&kind!=='rotate')throw Error('bot_already_connected');
   if(existing&&!['staged','disabled',...(kind==='rotate'?['active']:[])].includes(existing.status))throw Error('unsupported_bot_schema');
   if(kind==='rotate'&&existing?.bot_id!==botId)throw Error('bot_identity_mismatch');
   const owner=await c.query('SELECT organization_id FROM crm_tenant.bot_ownership WHERE bot_id=$1 FOR UPDATE',[botId]);
   if(owner.rowCount&&owner.rows[0].organization_id!==ref.organization_id)throw Error('bot_already_connected');
   if(!owner.rowCount)await c.query('INSERT INTO crm_tenant.bot_ownership(bot_id,organization_id) VALUES($1,$2)',[botId,ref.organization_id]);
   const nextRevision=(existing?.revision||0)+1,tokenBox=botCrypto.seal(key,ref.organization_id,botId,nextRevision,botToken),secretBox=botCrypto.sealWebhookSecret(key,ref.organization_id,botId,nextRevision,route,secret);
   if(existing){
    if(existing.bot_id!==botId)await c.query('DELETE FROM crm_tenant.bot_routes WHERE organization_id=$1 AND bot_id=$2',[ref.organization_id,existing.bot_id]);
    await c.query("UPDATE crm_tenant.bots SET bot_id=$2,revision=$3,token_box=$4::jsonb,previous_webhook_present=$5,status='pending',operation_id=$6,operation_kind=$7,operation_started_at=now(),updated_at=now() WHERE organization_id=$1",[ref.organization_id,botId,nextRevision,JSON.stringify(tokenBox),previousWebhookPresent,op,kind]);
   }else await c.query("INSERT INTO crm_tenant.bots(organization_id,bot_id,revision,token_box,previous_webhook_present,status,operation_id,operation_kind,operation_started_at) VALUES($1,$2,$3,$4::jsonb,$5,'pending',$6,$7,now())",[ref.organization_id,botId,nextRevision,JSON.stringify(tokenBox),previousWebhookPresent,op,kind]);
   await c.query("INSERT INTO crm_tenant.bot_routes(route_id,organization_id,bot_id,revision,target_url,secret_box,secret_hash,status,operation_id) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,'pending',$8)",[route,ref.organization_id,botId,nextRevision,url,JSON.stringify(secretBox),botCrypto.hashWebhookSecret(secret),op]);
   identity.audit(state,actor,kind==='rotate'?'telegram_bot_rotation_requested':'telegram_bot_connection_requested','integration','telegram');await saveOrganization(c,ref.organization_id,state);
   return {organizationId:ref.organization_id,botId,revision:nextRevision,operationId:op,operationKind:kind,routeId:route,targetUrl:url,botToken,secret};
  });}catch(error){if(error?.code==='23505')throw Error('bot_already_connected');throw error;}
  return value;
 }
 async function reserveDisable(ref,sessionToken,botId){
  const op=operationId();return lockedManager(ref,sessionToken,async(c,state,actor)=>{
   assertNoAiSend(state);
   const found=await selectBot(c,ref.organization_id);if(found.rowCount!==1||found.rows[0].bot_id!==botId||found.rows[0].status!=='active')throw Error('webhook_result_unresolved');
   const row=found.rows[0];await c.query("UPDATE crm_tenant.bots SET status='pending',operation_id=$2,operation_kind='disable',operation_started_at=now(),updated_at=now() WHERE organization_id=$1",[ref.organization_id,op]);
   identity.audit(state,actor,'telegram_bot_disable_requested','integration','telegram');await saveOrganization(c,ref.organization_id,state);
   return {organizationId:ref.organization_id,botId,revision:row.revision,operationId:op,operationKind:'disable',botToken:botCrypto.unseal(key,ref.organization_id,botId,row.revision,row.token_box)};
  });
 }
 async function finishOperation(operation){
  return transaction(pool,async c=>{
   const organization=await c.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[operation.organizationId]);if(organization.rowCount!==1)throw Error('webhook_operation_changed');
   const state=organization.rows[0].payload,exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[operation.organizationId,JSON.stringify(state)]);if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   const found=await selectBot(c,operation.organizationId);if(found.rowCount!==1||found.rows[0].bot_id!==operation.botId||found.rows[0].operation_id!==operation.operationId||found.rows[0].operation_kind!==operation.operationKind)throw Error('webhook_operation_changed');
   if(operation.operationKind==='disable'){
    await c.query('DELETE FROM crm_tenant.bot_routes WHERE organization_id=$1 AND bot_id=$2',[operation.organizationId,operation.botId]);
    await c.query("UPDATE crm_tenant.bots SET status='disabled',token_box=NULL,previous_webhook_present=false,operation_id=NULL,operation_kind=NULL,operation_started_at=NULL,revision=revision+1,updated_at=now() WHERE organization_id=$1 AND operation_id=$2",[operation.organizationId,operation.operationId]);
    identity.audit(state,{id:'system',name:'Система'},'telegram_bot_disabled','integration','telegram');
   }else{
    await c.query("UPDATE crm_tenant.bot_routes SET status='retiring',expires_at=now()+($3::int * interval '1 minute') WHERE organization_id=$1 AND bot_id=$2 AND status='active'",[operation.organizationId,operation.botId,ROUTE_GRACE_MINUTES]);
    const activated=await c.query("UPDATE crm_tenant.bot_routes SET status='active',expires_at=NULL WHERE organization_id=$1 AND bot_id=$2 AND route_id=$3 AND revision=$4 AND operation_id=$5 AND status='pending'",[operation.organizationId,operation.botId,operation.routeId,operation.revision,operation.operationId]);
    if(activated.rowCount!==1)throw Error('webhook_operation_changed');
    await c.query("DELETE FROM crm_tenant.bot_routes WHERE organization_id=$1 AND bot_id=$2 AND status='retiring' AND expires_at<=now()",[operation.organizationId,operation.botId]);
    await c.query("UPDATE crm_tenant.bots SET status='active',operation_id=NULL,operation_kind=NULL,operation_started_at=NULL,updated_at=now() WHERE organization_id=$1 AND bot_id=$2 AND operation_id=$3",[operation.organizationId,operation.botId,operation.operationId]);
    identity.audit(state,{id:'system',name:'Система'},operation.operationKind==='rotate'?'telegram_bot_rotated':'telegram_bot_connected','integration','telegram');
   }
   await saveOrganization(c,operation.organizationId,state);return true;
  });
 }
 async function markUnknown(operation){
  return transaction(pool,async c=>{
   const organization=await c.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[operation.organizationId]);if(organization.rowCount!==1)return false;
   const state=organization.rows[0].payload,exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[operation.organizationId,JSON.stringify(organization.rows[0].payload)]);if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   const found=await selectBot(c,operation.organizationId);if(found.rowCount!==1||found.rows[0].operation_id!==operation.operationId||found.rows[0].operation_kind!==operation.operationKind)return false;
   await c.query("UPDATE crm_tenant.bots SET status='unknown',updated_at=now() WHERE organization_id=$1 AND operation_id=$2",[operation.organizationId,operation.operationId]);
   identity.audit(state,{id:'system',name:'Система'},'telegram_bot_operation_unknown','integration','telegram');await saveOrganization(c,operation.organizationId,state);return true;
  });
 }
 async function performSetWebhook(operation){
  try{
   const result=await createTelegram(external,operation.botToken).setWebhook(operation.targetUrl,operation.secret);
   if(result?.ok!==true||result.result!==true)throw Error('webhook_provider_rejected');
   await finishOperation(operation);return {connected:true,status:'active'};
  }catch(_){await markUnknown(operation).catch(()=>{});throw Error('webhook_result_unknown');}
 }
 async function performDeleteWebhook(operation){
  try{
   const result=await createTelegram(external,operation.botToken).deleteWebhook();
   if(result?.ok!==true||result.result!==true)throw Error('webhook_provider_rejected');
   await finishOperation(operation);return {connected:false,status:'disabled'};
  }catch(_){await markUnknown(operation).catch(()=>{});throw Error('webhook_result_unknown');}
 }
 async function connectForToken(sessionToken,botToken,{replaceExistingWebhook=false}={}){
  if(typeof replaceExistingWebhook!=='boolean')throw Error('invalid_bot');const base=configuredBase(),snapshot=await managerSnapshot(sessionToken),current=snapshot.bot;
  if(current&&['pending','unknown'].includes(current.status))throw Error('webhook_result_unresolved');
  if(current?.status==='active')throw Error('bot_already_connected');
  if(current&&!['staged','disabled'].includes(current.status))throw Error('unsupported_bot_schema');
  const info=await verifyTelegramBot(botToken,external),previousUrl=await inspectWebhook(botToken);
  const previousWebhookPresent=checkExistingUrl(previousUrl,snapshot.routes,replaceExistingWebhook);
  const route=routeId(),secret=secretValue(),target=makeTarget(base,route),operation=await reserveConnect(snapshot.reference,sessionToken,{botId:info.id,botToken,url:target,secret,previousWebhookPresent,kind:'connect'});
  return performSetWebhook(operation);
 }
 async function rotateForToken(sessionToken,botToken,{replaceExistingWebhook=false}={}){
  if(typeof replaceExistingWebhook!=='boolean')throw Error('invalid_bot');const base=configuredBase(),snapshot=await managerSnapshot(sessionToken),current=snapshot.bot;
  if(!current||current.status==='disabled'||current.status==='staged')throw Error('bot_not_connected');
  if(['pending','unknown'].includes(current.status))throw Error('webhook_result_unresolved');
  if(current.status!=='active')throw Error('unsupported_bot_schema');
  const info=await verifyTelegramBot(botToken,external);if(info.id!==current.bot_id)throw Error('bot_identity_mismatch');
  const previousUrl=await inspectWebhook(botToken);const previousWebhookPresent=checkExistingUrl(previousUrl,snapshot.routes,replaceExistingWebhook);
  const route=routeId(),secret=secretValue(),target=makeTarget(base,route),operation=await reserveConnect(snapshot.reference,sessionToken,{botId:info.id,botToken,url:target,secret,previousWebhookPresent,kind:'rotate'});
  return performSetWebhook(operation);
 }
 async function disconnectForToken(sessionToken,{confirmExternalWebhook=false}={}){
  if(typeof confirmExternalWebhook!=='boolean')throw Error('invalid_bot');const snapshot=await managerSnapshot(sessionToken),current=snapshot.bot;
  if(!current)return {connected:false,status:'not_configured'};
  if(current.status==='disabled')return {connected:false,status:'disabled'};
  if(['pending','unknown'].includes(current.status))throw Error('webhook_result_unresolved');
  if(current.status==='staged'){
   return lockedManager(snapshot.reference,sessionToken,async(c,state,actor)=>{
    assertNoAiSend(state);
    const found=await selectBot(c,snapshot.organizationId);if(found.rowCount!==1||found.rows[0].bot_id!==current.bot_id||found.rows[0].status!=='staged')throw Error('webhook_result_unresolved');
    await c.query("UPDATE crm_tenant.bots SET status='disabled',token_box=NULL,previous_webhook_present=false,revision=revision+1,updated_at=now() WHERE organization_id=$1",[snapshot.organizationId]);
    identity.audit(state,actor,'telegram_bot_disabled','integration','telegram');await saveOrganization(c,snapshot.organizationId,state);return {connected:false,status:'disabled'};
   });
  }
  if(current.status!=='active')throw Error('unsupported_bot_schema');
  const token=botCrypto.unseal(key,snapshot.organizationId,current.bot_id,current.revision,current.token_box),url=await inspectWebhook(token),known=new Set(snapshot.routes.map(route=>route.target_url));
  if(url&&!known.has(url)&&!confirmExternalWebhook)throw Error('webhook_ownership_mismatch');
  if(!url){
   return lockedManager(snapshot.reference,sessionToken,async(c,state,actor)=>{
    assertNoAiSend(state);
    const found=await selectBot(c,snapshot.organizationId);if(found.rowCount!==1||found.rows[0].bot_id!==current.bot_id||found.rows[0].status!=='active')throw Error('webhook_result_unresolved');
    await c.query('DELETE FROM crm_tenant.bot_routes WHERE organization_id=$1 AND bot_id=$2',[snapshot.organizationId,current.bot_id]);
    await c.query("UPDATE crm_tenant.bots SET status='disabled',token_box=NULL,previous_webhook_present=false,revision=revision+1,updated_at=now() WHERE organization_id=$1",[snapshot.organizationId]);
    identity.audit(state,actor,'telegram_bot_disabled','integration','telegram');await saveOrganization(c,snapshot.organizationId,state);return {connected:false,status:'disabled'};
   });
  }
  const operation=await reserveDisable(snapshot.reference,sessionToken,current.bot_id);return performDeleteWebhook(operation);
 }
 async function claimReconcile(sessionToken){
  const ref=await sessionReference(sessionToken);
  return lockedManager(ref,sessionToken,async(c,state)=>{
   assertNoAiSend(state);
   const found=await selectBot(c,ref.organization_id);if(found.rowCount!==1)throw Error('bot_not_connected');const row=found.rows[0];
   if(row.status==='active')return {done:{connected:true,status:'active'}};
   if(row.status==='disabled')return {done:{connected:false,status:'disabled'}};
   if(!currentOperation(row))throw Error('webhook_result_unresolved');
   if(row.status==='pending'&&recentOperation(row))throw Error('webhook_operation_in_progress');
   await c.query("UPDATE crm_tenant.bots SET status='pending',operation_started_at=now(),updated_at=now() WHERE organization_id=$1 AND operation_id=$2",[ref.organization_id,row.operation_id]);
   const op={organizationId:ref.organization_id,botId:row.bot_id,revision:row.revision,operationId:row.operation_id,operationKind:row.operation_kind,botToken:botCrypto.unseal(key,ref.organization_id,row.bot_id,row.revision,row.token_box)};
   if(op.operationKind!=='disable'){
    const routes=await selectRoutes(c,ref.organization_id,row.bot_id);const pending=routes.rows.find(route=>route.status==='pending'&&route.operation_id===op.operationId&&route.revision===op.revision);
    if(!pending)throw Error('unsupported_bot_schema');op.routeId=pending.route_id;op.targetUrl=pending.target_url;op.secret=botCrypto.unsealWebhookSecret(key,ref.organization_id,row.bot_id,pending.revision,pending.route_id,pending.secret_box);
   }
   return {operation:op};
  });
 }
 async function reconcileForToken(sessionToken){
  await ensureKey();const claimed=await claimReconcile(sessionToken);if(claimed.done)return claimed.done;
  return claimed.operation.operationKind==='disable'?performDeleteWebhook(claimed.operation):performSetWebhook(claimed.operation);
 }
 async function statusForToken(sessionToken){
  const snapshot=await managerSnapshot(sessionToken),row=snapshot.bot;
  if(!row)return {connected:false,status:'not_configured'};
  return {connected:row.status==='active',status:row.status==='staged'?'not_configured':row.status};
 }
 async function channelReadyForToken(sessionToken){
  await ensureKey();const ref=await sessionReference(sessionToken);
  const result=await pool.query('SELECT status FROM crm_tenant.bots WHERE organization_id=$1',[ref.organization_id]);
  return result.rowCount===1&&result.rows[0].status==='active';
 }
 async function credentialsForWorker(organizationId){
  if(!ORG.test(organizationId))throw Error('invalid_tenant_worker_scope');await ensureKey();
  const result=await pool.query("SELECT bot_id,revision,token_box,status FROM crm_tenant.bots WHERE organization_id=$1",[organizationId]);
  if(result.rowCount!==1||result.rows[0].status!=='active')return null;
  const row=result.rows[0];try{return {organizationId,botId:row.bot_id,revision:Number(row.revision),token:botCrypto.unseal(key,organizationId,row.bot_id,Number(row.revision),row.token_box)};}
  catch(_){throw Error('bot_credentials_unavailable');}
 }
 async function processWebhook(route,secret,update,processUpdate){
  if(typeof route!=='string'||!ROUTE.test(route)||typeof processUpdate!=='function')throw Error('invalid_webhook');
  if(!update||typeof update!=='object'||Array.isArray(update)||!Number.isSafeInteger(update.update_id)||update.update_id<0)throw Error('invalid_update');
  await ensureKey();
  const hint=await pool.query('SELECT organization_id FROM crm_tenant.bot_routes WHERE route_id=$1',[route]);if(hint.rowCount!==1)throw Error('invalid_webhook');
  try{return await transaction(pool,async c=>{
   const organizationId=hint.rows[0].organization_id;
   const organization=await c.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[organizationId]);if(organization.rowCount!==1)throw Error('invalid_webhook');
   const routeResult=await c.query("SELECT r.organization_id,r.bot_id,r.revision,r.secret_box,r.secret_hash,r.status,r.expires_at,r.operation_id,b.status AS bot_status,b.operation_id AS bot_operation_id FROM crm_tenant.bot_routes r JOIN crm_tenant.bots b ON b.organization_id=r.organization_id AND b.bot_id=r.bot_id WHERE r.organization_id=$1 AND r.route_id=$2 AND r.status IN ('active','pending','retiring') AND (r.status<>'retiring' OR r.expires_at>now()) AND b.status IN ('active','pending','unknown') AND (r.status<>'pending' OR r.operation_id=b.operation_id) FOR UPDATE OF b,r",[organizationId,route]);
   if(routeResult.rowCount!==1||!validSecretHash(secret,routeResult.rows[0].secret_hash))throw Error('invalid_webhook');
   const row=routeResult.rows[0],exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[organizationId,JSON.stringify(organization.rows[0].payload)]);
   if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   const reserved=await c.query('INSERT INTO crm_tenant.bot_updates(bot_id,update_id) VALUES($1,$2) ON CONFLICT(bot_id,update_id) DO NOTHING RETURNING bot_id',[row.bot_id,String(update.update_id)]);
   if(reserved.rowCount!==1)return {status:200,data:{ok:true}};
   const state=organization.rows[0].payload;if(state.jobs===undefined)state.jobs=[];
   const tenantContext={organizationId,botId:row.bot_id,botRevision:Number(row.revision),botStatus:row.bot_status,routeStatus:row.status,routeId:route};
   const result=processUpdate(state,update,tenantContext);if(result&&typeof result.then==='function')throw Error('async_webhook_transaction_forbidden');
   if(!result||!Number.isInteger(result.status)||result.status<200||result.status>=300){const rejected=Error('webhook_update_rejected');rejected.response=result;throw rejected;}
   const saved=await c.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[organizationId,JSON.stringify(state)]);
   if(saved.rowCount!==1||!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('tenant_roundtrip_mismatch');
   return result;
  });}catch(e){if(e.response)return e.response;throw e;}
 }
 return {ready:ensureKey,connectForToken,rotateForToken,disconnectForToken,reconcileForToken,statusForToken,channelReadyForToken,credentialsForWorker,processWebhook};
}
module.exports={initializeBotSchema,createTenantBotRegistry};
