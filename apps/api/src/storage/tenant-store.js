'use strict';
// Tenant storage used by the explicit tenant runtime. Schema initialization
// remains an explicit operation; importing this module never runs DDL or changes
// a database or webhook.
const crypto=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const identity=require('../workflow/identity');
const {matchesRequired}=require('../workflow/clinic-login');
const tenantSchema=require('./tenant-schema');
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
// shared mode prepares crm_tenant next to clinic_state without moving data.
async function initializeTenantSchema(pool,expectedDatabase,options={}){
 return transaction(pool,client=>tenantSchema.initializeTenantSchemaInTransaction(client,expectedDatabase,options));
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
 async function transact(id,fn){
  if(!ORG.test(id)||typeof fn!=='function')throw Error('invalid_organization');
  return transaction(pool,async c=>{
   const r=await lockQuery(c,'SELECT name,payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[id]);if(r.rowCount!==1)throw Error('organization_not_found');
   const state=validState(r.rows[0].payload);
   const exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[id,JSON.stringify(state)]);
   if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   // Older valid legacy snapshots may omit jobs. Keep the migration payload
   // exact until after its PostgreSQL round-trip check, then expose an empty
   // queue to tenant handlers without mutating an otherwise-read-only request.
   if(state.jobs===undefined)state.jobs=[];
   const beforeState=structuredClone(state),before=indexes(state),scope={organizationId:id,organizationName:r.rows[0].name};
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
 return {register,login,transactByToken,setMonitoring,reportPoolError};
}
module.exports={initializeTenantSchema,createTenantStore,tenantIndexes:indexes};
