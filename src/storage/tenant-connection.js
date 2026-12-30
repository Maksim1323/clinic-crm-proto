'use strict';
// An explicit tenant pool. It never initializes a schema or opens the legacy
// store, and it must not be used as the ordinary server's unscoped store.
const {Pool}=require('pg');
const {createTenantStore}=require('./tenant-store');
const {createTenantBotRegistry}=require('./tenant-bot-registry');
const REQUIRED_COLUMNS={
 schema_version:{id:['integer',true],version:['integer',true]},
 organizations:{id:['text',true],name:['text',true],payload:['jsonb',true],revision:['bigint',true]},
 logins:{login:['text',true],organization_id:['text',true],user_id:['text',true]},
 sessions:{token_hash:['text',true],organization_id:['text',true],user_id:['text',true]}
};
const REQUIRED_CONSTRAINTS=[
 ['schema_version','p',['id'],null,null,[]],['organizations','p',['id'],null,null,[]],
 ['logins','p',['login'],null,null,[]],['sessions','p',['token_hash'],null,null,[]],
 ['logins','u',['organization_id','user_id'],null,null,[]],
 ['logins','f',['organization_id'],'crm_tenant','organizations',['id']],
 ['sessions','f',['organization_id','user_id'],'crm_tenant','logins',['organization_id','user_id']]
];
function same(a,b){return JSON.stringify(a)===JSON.stringify(b);}
async function checkSchema(pool,expectedDatabase,sharedExistingDatabase){
 const c=await pool.connect();try{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const status=await c.query("SELECT current_database() AS name,to_regclass('public.clinic_state') AS legacy");
  if(status.rowCount!==1||status.rows[0].name!==expectedDatabase||(sharedExistingDatabase?!status.rows[0].legacy:status.rows[0].legacy!==null))throw Error('tenant_database_mismatch');
  const version=await c.query('SELECT version FROM crm_tenant.schema_version WHERE id=1');
  if(version.rowCount!==1||version.rows[0].version!==1)throw Error('unsupported_tenant_schema');
  const columns=await c.query("SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='crm_tenant' AND table_name=ANY($1::text[])",[Object.keys(REQUIRED_COLUMNS)]);
  for(const [table,fields] of Object.entries(REQUIRED_COLUMNS))for(const [field,[type,notNull]] of Object.entries(fields)){
   const column=columns.rows.find(x=>x.table_name===table&&x.column_name===field);
   if(!column||column.data_type!==type||(notNull&&column.is_nullable!=='NO'))throw Error('unsupported_tenant_schema');
  }
  const constraints=await c.query(`SELECT t.relname AS table_name,c.contype,
   ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(n,i) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.i) AS columns,
   fn.nspname AS referenced_schema,ft.relname AS referenced_table,
   ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(n,i) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.i) AS referenced_columns
   FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
   LEFT JOIN pg_class ft ON ft.oid=c.confrelid LEFT JOIN pg_namespace fn ON fn.oid=ft.relnamespace
   WHERE n.nspname='crm_tenant' AND t.relname=ANY($1::text[]) AND c.convalidated`,[Object.keys(REQUIRED_COLUMNS)]);
  for(const [table,type,fields,refSchema,refTable,refFields] of REQUIRED_CONSTRAINTS){
   if(!constraints.rows.some(r=>r.table_name===table&&r.contype===type&&same(r.columns,fields)&&(type!=='f'||r.referenced_schema===refSchema&&r.referenced_table===refTable&&same(r.referenced_columns,refFields))))throw Error('unsupported_tenant_schema');
  }
  await c.query('COMMIT');
  return {schemaVersion:1,validatedConstraints:REQUIRED_CONSTRAINTS.length,validatedForeignKeys:2};
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
function openTenantConnection({databaseUrl,expectedDatabase,legacyDatabaseName,sharedExistingDatabase=false,PoolClass=Pool}){
 if(typeof databaseUrl!=='string'||!databaseUrl||typeof expectedDatabase!=='string'||!expectedDatabase||expectedDatabase.length>63||typeof legacyDatabaseName!=='string'||!legacyDatabaseName||typeof sharedExistingDatabase!=='boolean'||(sharedExistingDatabase?expectedDatabase!==legacyDatabaseName:expectedDatabase===legacyDatabaseName))throw Error('tenant_database_configuration_required');
 const pool=new PoolClass({connectionString:databaseUrl,max:6,connectionTimeoutMillis:10000});
 const store=createTenantStore(pool);pool.on('error',()=>store.reportPoolError());
 const ready=checkSchema(pool,expectedDatabase,sharedExistingDatabase).catch(async e=>{await pool.end().catch(()=>{});if(['tenant_database_mismatch','unsupported_tenant_schema'].includes(e?.message))throw Error(e.message);throw Error('tenant_storage_unavailable');});
 let closed=false;
 async function close(){if(closed)return;closed=true;await pool.end().catch(()=>{});}
 return {ready,kind:'tenant-postgres',setMonitoring:store.setMonitoring,
  async check(){await ready;await pool.query('SELECT 1');},
  createBotRegistry(options){return createTenantBotRegistry({pool,...options});},
  async transact(){throw Error('unscoped_tenant_transaction_forbidden');},
  async transactByToken(token,fn){await ready;return store.transactByToken(token,fn);},
  async transactForWorker(organizationId,fn,botBinding=null){await ready;return store.transactForWorker(organizationId,fn,botBinding);},
  async pendingOrganizations(after='',limit=100){await ready;return store.pendingOrganizations(after,limit);},
  async login(login,password,clinicName){await ready;return store.login(login,password,clinicName);},
  async register(data){await ready;return store.register(data);},close};
}
module.exports={openTenantConnection,checkTenantSchema:checkSchema};
