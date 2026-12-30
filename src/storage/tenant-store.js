'use strict';
// Tenant storage used by the explicit tenant runtime. Schema initialization
// remains an explicit operation; importing this module never runs DDL or changes
// a database or webhook.
const crypto=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const identity=require('../workflow/identity');
const {matchesRequired}=require('../workflow/clinic-login');
const ORG=/^org_[a-f0-9]{32}$/;
const TOKEN=/^[a-zA-Z0-9_-]{43}$/;
const LOGIN=/^[a-zA-Z0-9_.-]{3,40}$/;
const HASH=/^[a-f0-9]{64}$/;
const USER=/^u_[a-f0-9]{32}$/;
function validState(s){
 if(!s||typeof s!=='object'||Array.isArray(s)||!Array.isArray(s.updates)||!s.conversations||typeof s.conversations!=='object'||Array.isArray(s.conversations)||!s.sends||typeof s.sends!=='object'||Array.isArray(s.sends)||(s.jobs!==undefined&&!Array.isArray(s.jobs)))throw Error('invalid_tenant_state');
 for(const key of ['staffUsers','staffSessions'])if(s[key]!==undefined&&(!s[key]||typeof s[key]!=='object'||Array.isArray(s[key])))throw Error('invalid_tenant_state');
 return s;
}
function indexes(s){
 validState(s);const logins=[],sessions=[],staffUsers=s.staffUsers||{},staffSessions=s.staffSessions||{};
 for(const [id,u] of Object.entries(staffUsers)){
  if(!USER.test(id)||id!==u?.id||typeof u.login!=='string'||!LOGIN.test(u.login))throw Error('invalid_tenant_user');
  logins.push([u.login.toLowerCase(),id]);
 }
 for(const [hash,session] of Object.entries(staffSessions)){
  if(!HASH.test(hash)||!session||!USER.test(session.userId)||!staffUsers[session.userId]||!Number.isSafeInteger(session.expiresAt))throw Error('invalid_tenant_session');
  sessions.push([hash,session.userId]);
 }
 logins.sort((a,b)=>a[0].localeCompare(b[0]));sessions.sort((a,b)=>a[0].localeCompare(b[0]));
 return {logins,sessions};
}
async function transaction(pool,fn){
 const c=await pool.connect();try{await c.query('BEGIN');const value=await fn(c);await c.query('COMMIT');return value;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
// Explicit operation only. The default requires a separate empty DB. The
// shared mode creates only crm_tenant next to the legacy schema; it does not
// migrate old data. Runtime startup never calls this initializer.
async function initializeTenantSchema(pool,expectedDatabase,{sharedExistingDatabase=false}={}){
 if(typeof expectedDatabase!=='string'||!expectedDatabase||expectedDatabase.length>63||typeof sharedExistingDatabase!=='boolean')throw Error('tenant_database_confirmation_required');
 return transaction(pool,async c=>{
  await c.query('SELECT pg_advisory_xact_lock(735812761)');
  const db=await c.query("SELECT current_database() AS name,to_regclass('public.clinic_state') AS legacy,to_regclass('crm_tenant.schema_version') AS version_table, EXISTS (SELECT 1 FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace WHERE r.relkind IN ('r','p','v','m','f','S') AND n.nspname NOT IN ('pg_catalog','information_schema','crm_tenant') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%') AS other_tables, EXISTS (SELECT 1 FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname='crm_tenant') AS tenant_objects");
  if(db.rowCount!==1||db.rows[0].name!==expectedDatabase)throw Error('tenant_database_mismatch');
  if(sharedExistingDatabase){if(!db.rows[0].legacy)throw Error('legacy_database_required');}
  else if(db.rows[0].legacy!==null||db.rows[0].other_tables!==false)throw Error('separate_empty_database_required');
  if(db.rows[0].version_table!==null){
   const version=await c.query('SELECT version FROM crm_tenant.schema_version WHERE id=1 FOR UPDATE');
   const tables=await c.query("SELECT to_regclass('crm_tenant.organizations') AS organizations,to_regclass('crm_tenant.logins') AS logins,to_regclass('crm_tenant.sessions') AS sessions");
   if(version.rowCount!==1||version.rows[0].version!==1||tables.rowCount!==1||!tables.rows[0].organizations||!tables.rows[0].logins||!tables.rows[0].sessions)throw Error('unsupported_tenant_schema');
   return;
  }
  if(db.rows[0].tenant_objects!==false)throw Error('unsupported_tenant_schema');
  await c.query('CREATE SCHEMA IF NOT EXISTS crm_tenant');
  await c.query('CREATE TABLE crm_tenant.schema_version (id integer PRIMARY KEY CHECK (id=1),version integer NOT NULL)');
  await c.query("CREATE TABLE crm_tenant.organizations (id text PRIMARY KEY CHECK (id ~ '^org_[a-f0-9]{32}$'),name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),payload jsonb NOT NULL,revision bigint NOT NULL DEFAULT 0)");
  await c.query('CREATE TABLE crm_tenant.logins (login text PRIMARY KEY,organization_id text NOT NULL REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,user_id text NOT NULL,UNIQUE(organization_id,user_id))');
  await c.query('CREATE TABLE crm_tenant.sessions (token_hash text PRIMARY KEY,organization_id text NOT NULL,user_id text NOT NULL,FOREIGN KEY (organization_id,user_id) REFERENCES crm_tenant.logins(organization_id,user_id) ON DELETE RESTRICT)');
  await c.query('INSERT INTO crm_tenant.schema_version(id,version) VALUES(1,1)');
 });
}
// Maintain only changed keys. The caller holds the organization's row lock.
// Delete dependent sessions before changing login rows to satisfy the FK.
async function syncIndexes(c,id,before,after){
 const oldLogin=new Map(before.logins),newLogin=new Map(after.logins),oldSession=new Map(before.sessions),newSession=new Map(after.sessions);
 const changedUsers=new Set();
 for(const [login,uid] of before.logins)if(newLogin.get(login)!==uid)changedUsers.add(uid);
 for(const [hash,uid] of before.sessions)if(newSession.get(hash)!==uid||changedUsers.has(uid))await c.query('DELETE FROM crm_tenant.sessions WHERE token_hash=$1 AND organization_id=$2',[hash,id]);
 for(const [login,uid] of before.logins)if(newLogin.get(login)!==uid)await c.query('DELETE FROM crm_tenant.logins WHERE login=$1 AND organization_id=$2',[login,id]);
 for(const [login,uid] of after.logins)if(oldLogin.get(login)!==uid)await c.query('INSERT INTO crm_tenant.logins(login,organization_id,user_id) VALUES($1,$2,$3)',[login,id,uid]);
 for(const [hash,uid] of after.sessions)if(oldSession.get(hash)!==uid||changedUsers.has(uid))await c.query('INSERT INTO crm_tenant.sessions(token_hash,organization_id,user_id) VALUES($1,$2,$3)',[hash,id,uid]);
}
function createTenantStore(pool){
 if(!pool||typeof pool.connect!=='function'||typeof pool.query!=='function')throw Error('tenant_pool_required');
 let onLockWait=()=>{},onPoolError=()=>{};
 function setMonitoring({onLockWait:lockObserver=()=>{},onPoolError:poolObserver=()=>{}}={}){if(typeof lockObserver!=='function'||typeof poolObserver!=='function')throw Error('invalid_storage_observer');onLockWait=lockObserver;onPoolError=poolObserver;}
 function reportPoolError(){try{onPoolError('tenant');}catch(_){}}
 async function lockQuery(client,sql,params){const started=process.hrtime.bigint();try{return await client.query(sql,params);}finally{try{onLockWait('tenant',Number(process.hrtime.bigint()-started)/1e6);}catch(_){}}}
 async function create(id,name,state){

  if(!ORG.test(id)||typeof name!=='string'||!name.trim()||name.length>120)throw Error('invalid_organization');
  const after=indexes(state);
  return transaction(pool,async c=>{
   const saved=await c.query('INSERT INTO crm_tenant.organizations(id,name,payload) VALUES($1,$2,$3::jsonb) RETURNING payload',[id,name.trim(),JSON.stringify(state)]);
   if(saved.rowCount!==1||!isDeepStrictEqual(state,saved.rows[0].payload))throw Error('tenant_roundtrip_mismatch');
   await syncIndexes(c,id,{logins:[],sessions:[]},after);
  });
 }
 async function transact(id,fn,{botBinding=null}={}){
  if(!ORG.test(id)||typeof fn!=='function')throw Error('invalid_organization');
  if(botBinding!==null&&(!botBinding||!/^\d{5,15}$/.test(botBinding.botId)||!Number.isSafeInteger(botBinding.revision)||botBinding.revision<1))throw Error('invalid_tenant_worker_scope');
  return transaction(pool,async c=>{
   const r=await lockQuery(c,'SELECT name,payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[id]);if(r.rowCount!==1)throw Error('organization_not_found');
   let bot=null;
   if(botBinding){
    const current=await lockQuery(c,"SELECT bot_id,revision,status FROM crm_tenant.bots WHERE organization_id=$1 FOR SHARE",[id]);
    if(current.rowCount!==1||current.rows[0].bot_id!==botBinding.botId||Number(current.rows[0].revision)!==botBinding.revision||current.rows[0].status!=='active')throw Error('tenant_ai_bot_changed');
    bot={botId:current.rows[0].bot_id,revision:Number(current.rows[0].revision)};
   }
   const state=validState(r.rows[0].payload);
   const exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[id,JSON.stringify(state)]);
   if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   // Older valid legacy snapshots may omit jobs. Keep the migration payload
   // exact until after its PostgreSQL round-trip check, then expose an empty
   // queue to tenant handlers without mutating an otherwise-read-only request.
   if(state.jobs===undefined)state.jobs=[];
   const beforeState=structuredClone(state),before=indexes(state),scope={organizationId:id,organizationName:r.rows[0].name,bot};
   const value=fn(state,r.rows[0].name,scope);if(value&&typeof value.then==='function')throw Error('async_transaction_forbidden');
   const after=indexes(state);
   if(isDeepStrictEqual(state,beforeState))return value;
   const saved=await c.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[id,JSON.stringify(state)]);
   if(saved.rowCount!==1||!isDeepStrictEqual(state,saved.rows[0].payload))throw Error('tenant_roundtrip_mismatch');
   if(!isDeepStrictEqual(before,after))await syncIndexes(c,id,before,after);return value;
  });
 }
 async function transactByToken(token,fn){
  if(typeof token!=='string'||!TOKEN.test(token)||typeof fn!=='function')throw Error('unauthorized');
  const found=await pool.query('SELECT organization_id,user_id FROM crm_tenant.sessions WHERE token_hash=$1',[identity.hash(token)]);
  if(found.rowCount!==1)throw Error('unauthorized');const {organization_id:id,user_id:uid}=found.rows[0];
  return transact(id,(state,_name,scope)=>{const user=identity.resolve(state,token);if(!user||user.id!==uid)throw Error('unauthorized');return fn(state,user,scope);});
 }
 async function transactForWorker(organizationId,fn,botBinding=null){
  if(!ORG.test(organizationId)||typeof fn!=='function')throw Error('invalid_tenant_worker_scope');
  return transact(organizationId,fn,{botBinding});
 }
 async function pendingOrganizations(after='',limit=100){
  if(typeof after!=='string'||(after&&!ORG.test(after))||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('invalid_tenant_job_scan');
  const result=await pool.query("SELECT o.id FROM crm_tenant.organizations o WHERE o.id>$1 AND EXISTS (SELECT 1 FROM crm_tenant.bots b WHERE b.organization_id=o.id AND b.status='active') AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.payload->'jobs')='array' THEN o.payload->'jobs' ELSE '[]'::jsonb END) AS jobs(job) WHERE jobs.job->>'tenantId'=o.id AND jobs.job->>'stage' IN ('queued','generating','sending')) ORDER BY o.id LIMIT $2",[after,limit]);
  return result.rows.map(row=>row.id);
 }
 async function register(data){

  if(!data||typeof data!=='object'||Array.isArray(data)||typeof data.organizationName!=='string'||!data.organizationName.trim()||data.organizationName.length>120)return {status:400,error:'Укажите название клиники (до 120 символов).'};
  const issue=identity.credentials(data.login,data.name,data.password);if(issue)return {status:400,error:issue};
  const secret=await identity.passwordHash(data.password),state={updates:[],conversations:{},sends:{},jobs:[]};
  const made=identity.bootstrap(state,{login:data.login,name:data.name},secret);
  const id='org_'+crypto.randomUUID().replaceAll('-','');
  try{await create(id,data.organizationName,state);}catch(e){if(e.code==='23505'&&e.constraint==='logins_pkey')return {status:409,error:'Такой логин уже занят.'};throw e;}
  return {status:200,user:made.user,token:made.token};
 }
 async function login(loginName,password,clinicName){
  if(typeof loginName!=='string'||!LOGIN.test(loginName)||typeof password!=='string'||Buffer.byteLength(password)>512||typeof clinicName!=='string'||!clinicName.trim()||clinicName.length>120)return {status:400};
  const found=await pool.query('SELECT organization_id,user_id FROM crm_tenant.logins WHERE login=$1',[loginName.toLowerCase()]);
  if(found.rowCount!==1){await identity.passwordMatches(password,{salt:'0'.repeat(32),hash:'0'.repeat(64)});return {status:401};}
  const {organization_id:id,user_id:uid}=found.rows[0];
  const snap=await transact(id,s=>{identity.ensure(s);return {user:s.staffUsers[uid]||null,count:identity.currentFailures(s,loginName).length};});
  if(snap.count>=10)return {status:429};
  const verified=await identity.passwordMatches(password,snap.user?.password||{salt:'0'.repeat(32),hash:'0'.repeat(64)});
  return transact(id,(s,organizationName)=>{
   identity.ensure(s);if(identity.currentFailures(s,loginName).length>=10)return {status:429};const u=s.staffUsers[uid];
   if(!verified||!matchesRequired(clinicName,organizationName)||!u?.active||u.id!==uid||u.login.toLowerCase()!==loginName.toLowerCase()||u.password?.hash!==snap.user?.password?.hash||u.passwordRevision!==snap.user?.passwordRevision){
    const first=identity.currentFailures(s,loginName).length===0;identity.failure(s,loginName);if(first)identity.audit(s,{id:'anonymous',name:'Неизвестный'},'login_failed','auth','');return {status:401};
   }
   delete s.staffLoginFailures[identity.hash(loginName.toLowerCase())];identity.audit(s,u,'login_success','auth','');return {status:200,user:identity.publicUser(u),token:identity.issue(s,u)};
  });
 }
 return {register,login,transactByToken,transactForWorker,pendingOrganizations,setMonitoring,reportPoolError};
}
module.exports={initializeTenantSchema,createTenantStore,tenantIndexes:indexes};
