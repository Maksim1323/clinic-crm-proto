'use strict';
// Isolated research store; deliberately cannot connect to production. This is
// NOT wired into the server and is NOT an access-control boundary by itself.
const {Pool}=require('pg');
const {isDeepStrictEqual}=require('node:util');
const {preview}=require('./tenant-migration-preview');
const relational=require('./relational-state');
const identity=require('../workflow/identity');
const ID=/^(?:first|org_[a-f0-9]{32})$/;
function openExperimentalStore(databaseUrl){
 let url;try{url=new URL(databaseUrl);}catch(_){throw Error('experimental_database_only');}
 if(!['postgres:','postgresql:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.pathname!=='/crm_org_test'||url.search||url.hash)throw Error('experimental_database_only');
 const pool=new Pool({connectionString:databaseUrl,max:6,connectionTimeoutMillis:10000});
 const ready=(async()=>{
  const c=await pool.connect();try{
   const r=await c.query('SELECT current_database() AS db, inet_server_addr()::text AS addr');
   if(r.rows[0].db!=='crm_org_test'||!['127.0.0.1/32','127.0.0.1','::1/128','::1'].includes(r.rows[0].addr))throw Error('experimental_database_only');
   await c.query('CREATE SCHEMA IF NOT EXISTS crm_org_experiment');
   await c.query('CREATE TABLE IF NOT EXISTS crm_org_experiment.organizations (id text PRIMARY KEY,name text NOT NULL,payload jsonb NOT NULL,revision bigint NOT NULL DEFAULT 0)');
   await c.query('CREATE TABLE IF NOT EXISTS crm_org_experiment.migration (id integer PRIMARY KEY CHECK(id=1),source_hash text NOT NULL,created_at timestamptz NOT NULL DEFAULT now())');
   await c.query('CREATE TABLE IF NOT EXISTS crm_org_experiment.logins (login text PRIMARY KEY,organization_id text NOT NULL REFERENCES crm_org_experiment.organizations(id),user_id text NOT NULL, UNIQUE(organization_id,user_id))');
   await c.query('CREATE TABLE IF NOT EXISTS crm_org_experiment.sessions (token_hash text PRIMARY KEY,organization_id text NOT NULL REFERENCES crm_org_experiment.organizations(id),user_id text NOT NULL)');
  }finally{c.release();}
 })();
 // Rebuild only the changed clinic's lookup records inside the same transaction.
 // Global unique constraints make duplicate logins or session hashes fail closed.
 async function syncIndexes(c,id,state){
  await c.query('DELETE FROM crm_org_experiment.sessions WHERE organization_id=$1',[id]);
  await c.query('DELETE FROM crm_org_experiment.logins WHERE organization_id=$1',[id]);
  for(const [uid,u] of Object.entries(state.staffUsers||{}).sort((a,b)=>a[0].localeCompare(b[0]))){
   if(!u||typeof u.login!=='string'||!/^[a-zA-Z0-9_.-]{3,40}$/.test(u.login))throw Error('invalid_login_index');
   await c.query('INSERT INTO crm_org_experiment.logins(login,organization_id,user_id) VALUES($1,$2,$3)',[u.login.toLowerCase(),id,uid]);
  }
  for(const [hash,session] of Object.entries(state.staffSessions||{}).sort((a,b)=>a[0].localeCompare(b[0]))){
   // Expired/legacy invalid sessions are preserved in the payload but not usable.
   if(!/^[a-f0-9]{64}$/.test(hash)||typeof session?.userId!=='string'||!state.staffUsers?.[session.userId])continue;
   await c.query('INSERT INTO crm_org_experiment.sessions(token_hash,organization_id,user_id) VALUES($1,$2,$3)',[hash,id,session.userId]);
  }
 }
 async function create(id,name,source){
  await ready;
  if(!ID.test(id)||typeof name!=='string'||!name.trim()||name.length>120)throw Error('invalid_organization');
  const candidate=preview(source).organizations.first.state;
  const c=await pool.connect();try{
   await c.query('BEGIN');
   const r=await c.query('INSERT INTO crm_org_experiment.organizations(id,name,payload) VALUES($1,$2,$3::jsonb) RETURNING payload',[id,name.trim(),JSON.stringify(candidate)]);
   if(!isDeepStrictEqual(candidate,r.rows[0].payload))throw Error('roundtrip_mismatch');
   await syncIndexes(c,id,candidate);
   await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 async function transactInternal(id,fn,guard){
  await ready;if(!ID.test(id)||typeof fn!=='function')throw Error('invalid_organization');
  const c=await pool.connect();try{
   await c.query('BEGIN');const r=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[id]);
   if(r.rowCount!==1)throw Error('organization_not_found');
   if(guard)await guard(c);
   const state=r.rows[0].payload;
   // Do not accept values that were silently rounded while parsing JSONB.
   const equal=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[id,JSON.stringify(state)]);
   if(!equal.rows[0].same)throw Error('roundtrip_mismatch');
   const value=fn(state);if(value&&typeof value.then==='function')throw Error('async_transaction_forbidden');
   preview(state);const out=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[id,JSON.stringify(state)]);
   if(!isDeepStrictEqual(state,out.rows[0].payload))throw Error('roundtrip_mismatch');
   await syncIndexes(c,id,state);
   await c.query('COMMIT');return value;
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 const transact=(id,fn)=>transactInternal(id,fn,null);
 // Recheck a previously authenticated webhook under the organization and bot
 // locks in the same transaction as the update. Lock order matches reconnect.
 async function transactWebhook(found,route,secret,fn){
  if(!found||!ID.test(found.organizationId)||typeof found.botId!=='string'||!Number.isSafeInteger(found.revision)||typeof route!=='string'||!/^[a-zA-Z0-9_-]{32}$/.test(route)||typeof secret!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(secret)||typeof fn!=='function')throw Error('invalid_webhook');
  return transactInternal(found.organizationId,fn,async c=>{
   const r=await c.query('SELECT 1 FROM crm_org_experiment.bots WHERE organization_id=$1 AND bot_id=$2 AND revision=$3 AND route_id=$4 AND secret_hash=$5 FOR UPDATE',[found.organizationId,found.botId,found.revision,route,identity.hash(secret)]);
   if(r.rowCount!==1)throw Error('invalid_webhook');
  });
 }
 // The organization is resolved only from a server-maintained session index.
 // Recheck the user and token inside the locked organization transaction so a
 // concurrent logout or password change cannot leave a usable stale lookup.
 async function transactByToken(token,fn){
  await ready;if(typeof token!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(token)||typeof fn!=='function')throw Error('unauthorized');
  const r=await pool.query('SELECT organization_id,user_id FROM crm_org_experiment.sessions WHERE token_hash=$1',[identity.hash(token)]);
  if(r.rowCount!==1)throw Error('unauthorized');
  return transact(r.rows[0].organization_id,state=>{
   const user=identity.resolve(state,token);
   if(!user||user.id!==r.rows[0].user_id)throw Error('unauthorized');
   return fn(state,user);
  });
 }
 async function organizationForToken(token){
  await ready;if(typeof token!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(token))throw Error('unauthorized');
  const r=await pool.query('SELECT organization_id,user_id FROM crm_org_experiment.sessions WHERE token_hash=$1',[identity.hash(token)]);if(r.rowCount!==1)throw Error('unauthorized');
  const {organization_id:id,user_id:uid}=r.rows[0];
  return transact(id,s=>{const u=identity.resolve(s,token);if(!u||u.id!==uid)throw Error('unauthorized');return id;});
 }
 // Worker-only operation: caller chooses an internally resolved organization;
 // verify the bot revision while holding the same locks used by reconnect.
 async function transactWithBot(id,expected,fn){
  if(!ID.test(id)||!expected||!Number.isSafeInteger(expected.revision)||typeof expected.route!=='string'||!/^[a-zA-Z0-9_-]{32}$/.test(expected.route)||typeof fn!=='function')throw Error('invalid_bot');
  return transactInternal(id,fn,async c=>{
   const bot=await c.query('SELECT 1 FROM crm_org_experiment.bots WHERE organization_id=$1 AND revision=$2 AND route_id=$3 FOR UPDATE',[id,expected.revision,expected.route]);
   if(bot.rowCount!==1)throw Error('bot_changed');
  });
 }
 async function transactByTokenWithBot(token,expected,fn){
  await ready;if(typeof token!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(token)||!expected||!Number.isSafeInteger(expected.revision)||typeof expected.route!=='string'||typeof fn!=='function')throw Error('unauthorized');
  const r=await pool.query('SELECT organization_id,user_id FROM crm_org_experiment.sessions WHERE token_hash=$1',[identity.hash(token)]);if(r.rowCount!==1)throw Error('unauthorized');
  const {organization_id:id,user_id:uid}=r.rows[0];
  const value=await transactInternal(id,s=>{const u=identity.resolve(s,token);if(!u||u.id!==uid)throw Error('unauthorized');return fn(s,u);},async c=>{
   const bot=await c.query('SELECT 1 FROM crm_org_experiment.bots WHERE organization_id=$1 AND revision=$2 AND route_id=$3 FOR UPDATE',[id,expected.revision,expected.route]);
   if(bot.rowCount!==1)throw Error('bot_changed');
  });return {organizationId:id,value};
 }
 // Internal local-test scheduler hint, not a claim or authorization. Work is
 // rechecked and claimed under organization/bot locks before any side effect.
 async function pendingOrganizations(after='',limit=20){
  await ready;if(typeof after!=='string'||after&&!ID.test(after)||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('invalid_scan');
  const r=await pool.query(`SELECT o.id FROM crm_org_experiment.organizations o JOIN crm_org_experiment.bots b ON b.organization_id=o.id
   WHERE o.id>$1 AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.payload->'jobs') j WHERE j->>'stage'='queued')
   AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(o.payload->'jobs') j WHERE j->>'stage' IN ('generating','sending')) ORDER BY o.id LIMIT $2`,[after,limit]);
  return r.rows.map(x=>x.id);
 }
 // Experimental login: lookup is server-side and the account is rechecked
 // under its clinic lock after the expensive password verification.
 async function login(loginName,password){
  await ready;
  if(typeof loginName!=='string'||!/^[a-zA-Z0-9_.-]{3,40}$/.test(loginName)||typeof password!=='string'||Buffer.byteLength(password)>512)return {status:400};
  const found=await pool.query('SELECT organization_id,user_id FROM crm_org_experiment.logins WHERE login=$1',[loginName.toLowerCase()]);
  if(found.rowCount!==1){await identity.passwordMatches(password,{salt:'0'.repeat(32),hash:'0'.repeat(64)});return {status:401};}
  const {organization_id:id,user_id:uid}=found.rows[0];
  const snap=await transact(id,s=>{identity.ensure(s);return {user:s.staffUsers[uid]||null,count:identity.currentFailures(s,loginName).length};});
  if(snap.count>=10)return {status:429};
  const verified=await identity.passwordMatches(password,snap.user?.password||{salt:'0'.repeat(32),hash:'0'.repeat(64)});
  return transact(id,s=>{
   identity.ensure(s);if(identity.currentFailures(s,loginName).length>=10)return {status:429};
   const u=s.staffUsers[uid];
   if(!verified||!u?.active||u.id!==uid||u.login.toLowerCase()!==loginName.toLowerCase()||u.password.hash!==snap.user?.password?.hash){
    const first=identity.currentFailures(s,loginName).length===0;identity.failure(s,loginName);if(first)identity.audit(s,{id:'anonymous',name:'Неизвестный'},'login_failed','auth','');return {status:401};
   }
   delete s.staffLoginFailures[identity.hash(loginName.toLowerCase())];identity.audit(s,u,'login_success','auth','');return {status:200,user:identity.publicUser(u),token:identity.issue(s,u)};
  });
 }
 // Experimental self-registration. The clinic, first manager and indexes are
 // committed together by create(); no session is returned on a failed commit.
 async function register(data){
  if(!data||typeof data!=='object'||Array.isArray(data)||typeof data.organizationName!=='string'||!data.organizationName.trim()||data.organizationName.length>120)return {status:400,error:'Укажите название клиники (до 120 символов).'};
  const issue=identity.credentials(data.login,data.name,data.password);if(issue)return {status:400,error:issue};
  const secret=await identity.passwordHash(data.password),state={updates:[],conversations:{},sends:{},jobs:[]};
  const made=identity.bootstrap(state,{login:data.login,name:data.name},secret);
  if(made.error)return {status:400,error:made.error};
  const id='org_'+require('node:crypto').randomUUID().replaceAll('-','');
  try{await create(id,data.organizationName,state);}catch(e){if(e.code==='23505')return {status:409,error:'Такой логин уже занят.'};throw e;}
  return {status:200,user:made.user,token:made.token};
 }
 // OFFLINE TEST RECOVERY ONLY: the caller must have stopped every application
 // instance first. This function cannot prove that a remote sender is stopped.
 // Never retry an uncertain send; preserve it for explicit human review.
 async function recoverAfterTestShutdown(confirmation){
  await ready;if(confirmation!=='ALL_TEST_INSTANCES_STOPPED')throw Error('test_shutdown_confirmation_required');
  const c=await pool.connect();try{
   await c.query('BEGIN');const rows=await c.query('SELECT id,payload FROM crm_org_experiment.organizations ORDER BY id FOR UPDATE');let recovered=0;
   for(const row of rows.rows){
    const state=row.payload;preview(state);
    const precise=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[row.id,JSON.stringify(state)]);if(!precise.rows[0]?.same)throw Error('roundtrip_mismatch');
    let changed=false;
    for(const entry of Object.values(state.sends))if(entry?.status==='pending'&&['experimental_manual','experimental_auto'].includes(entry.kind)){
     entry.status='unknown';entry.recoveredAt=new Date().toISOString();
     if(entry.kind==='experimental_auto'){
      const job=state.jobs.find(j=>j.id===entry.jobId&&j.owner===entry.owner&&j.stage==='sending');if(job)job.stage='done';
      const conversation=state.conversations[entry.chatId];if(conversation&&conversation.mode!=='assigned'){
       conversation.mode='waiting';conversation.modeVersion=(conversation.modeVersion||0)+1;conversation.waitingPaused=true;
       conversation.handoff={reason:'Результат отправки неизвестен — проверьте Telegram',summary:require('../workflow/triage').shortContext(conversation),at:entry.recoveredAt};
      }
     }
     identity.audit(state,{id:'system',name:'Система'},'experimental_send_recovery','conversation',entry.chatId||'');recovered++;changed=true;
    }
    if(changed){const saved=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[row.id,JSON.stringify(state)]);if(!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('roundtrip_mismatch');await syncIndexes(c,row.id,state);}
   }
   await c.query('COMMIT');return {recovered};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 // Test-only cutover experiment: lock legacy writers before reading the source,
 // then commit the new copy and a write fence in one transaction. This is not a
 // deployable migration; operational backup and rollback remain separate work.
 async function migrateLegacy(){
  await ready;const c=await pool.connect();try{
   await c.query('BEGIN');
   // Acquire the table lock BEFORE the row lock/trigger DDL to avoid a deadlock
   // with a legacy writer holding a RowExclusive table lock and waiting on rows.
   await c.query('LOCK TABLE clinic_state IN ACCESS EXCLUSIVE MODE');
   const receipt=await c.query('SELECT source_hash FROM crm_org_experiment.migration WHERE id=1');
   if(receipt.rowCount){
    const fence=await c.query("SELECT 1 FROM pg_trigger WHERE tgrelid='clinic_state'::regclass AND tgname='crm_org_experiment_legacy_fence' AND NOT tgisinternal AND tgenabled IN ('O','A')");
    const first=await c.query("SELECT 1 FROM crm_org_experiment.organizations WHERE id='first'");
    const source=await c.query('SELECT md5(payload::text) AS hash FROM clinic_state WHERE id=1');
    if(fence.rowCount!==1||first.rowCount!==1||source.rowCount!==1||source.rows[0].hash!==receipt.rows[0].source_hash)throw Error('migration_incomplete');
    await c.query('COMMIT');return {status:'already_migrated'};
   }
   const existing=await c.query('SELECT 1 FROM crm_org_experiment.organizations LIMIT 1');
   if(existing.rowCount)throw Error('target_not_empty');
   const legacy=await c.query('SELECT payload,md5(payload::text) AS hash FROM clinic_state WHERE id=1 FOR UPDATE');
   const meta=await c.query('SELECT version,legacy_hash FROM crm_v2.migration_meta WHERE id=1');
   if(legacy.rowCount!==1||meta.rowCount!==1||meta.rows[0].version!==1||legacy.rows[0].hash!==meta.rows[0].legacy_hash)throw Error('inconsistent_source');
   const source=relational.join(await relational.readMaps(c));
   if(!isDeepStrictEqual(source,legacy.rows[0].payload))throw Error('inconsistent_source');
   const candidate=preview(source).organizations.first.state;
   const precise=await c.query('SELECT payload=$1::jsonb AS same FROM clinic_state WHERE id=1',[JSON.stringify(candidate)]);
   if(!precise.rows[0]?.same)throw Error('roundtrip_mismatch');
   const inserted=await c.query("INSERT INTO crm_org_experiment.organizations(id,name,payload) VALUES('first','Первая клиника',$1::jsonb) RETURNING payload",[JSON.stringify(candidate)]);
   if(!isDeepStrictEqual(inserted.rows[0].payload,source))throw Error('roundtrip_mismatch');
   await syncIndexes(c,'first',candidate);
   await c.query("CREATE FUNCTION crm_org_experiment.block_legacy_writes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'legacy_write_blocked'; END $$");
   await c.query('CREATE TRIGGER crm_org_experiment_legacy_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON clinic_state FOR EACH STATEMENT EXECUTE FUNCTION crm_org_experiment.block_legacy_writes()');
   await c.query('INSERT INTO crm_org_experiment.migration(id,source_hash) VALUES(1,$1)',[legacy.rows[0].hash]);
   await c.query('COMMIT');return {status:'migrated'};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 async function check(){await ready;await pool.query('SELECT 1 FROM crm_org_experiment.organizations LIMIT 1');}
 return {ready,check,create,transact,transactWithBot,transactByToken,organizationForToken,transactByTokenWithBot,transactWebhook,pendingOrganizations,login,register,recoverAfterTestShutdown,migrateLegacy,close:()=>pool.end()};
}
module.exports={openExperimentalStore};
