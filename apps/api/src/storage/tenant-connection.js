'use strict';
// Tenant runtime is read-only with respect to schema management: startup and
// readiness verify PostgreSQL, the legacy CRM baseline, migration ledgers, and
// every required tenant table/index/constraint without running DDL.
const {Pool}=require('pg');
const {createTenantStore}=require('./tenant-store');
const {verifyDatabaseReady}=require('./schema-readiness');

async function checkSchema(pool,expectedDatabase,sharedExistingDatabase,verify=verifyDatabaseReady){
 const client=await pool.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const report=await verify(client,expectedDatabase,{sharedExistingDatabase,deep:false});
  await client.query('COMMIT');
  return report;
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
 finally{client.release();}
}
function openTenantConnection({databaseUrl,expectedDatabase,legacyDatabaseName,sharedExistingDatabase=false,PoolClass=Pool,verifyReady=verifyDatabaseReady}){
 if(typeof databaseUrl!=='string'||!databaseUrl||typeof expectedDatabase!=='string'||!expectedDatabase||expectedDatabase.length>63||typeof legacyDatabaseName!=='string'||!legacyDatabaseName||typeof sharedExistingDatabase!=='boolean'||(sharedExistingDatabase?expectedDatabase!==legacyDatabaseName:expectedDatabase===legacyDatabaseName))throw Error('tenant_database_configuration_required');
 const pool=new PoolClass({connectionString:databaseUrl,max:6,connectionTimeoutMillis:10000});
 const store=createTenantStore(pool);pool.on('error',()=>store.reportPoolError());
 const ready=checkSchema(pool,expectedDatabase,sharedExistingDatabase,verifyReady).catch(async error=>{
  await pool.end().catch(()=>{});
  if(['tenant_database_mismatch','unsupported_tenant_schema','unsupported_relational_schema_migration','relational_schema_migration_incomplete','unsupported_crm_schema','unsupported_clinic_state','postgres_version_unsupported','legacy_state_missing','legacy_mirror_out_of_sync','legacy_json_roundtrip_mismatch','legacy_backup_missing'].includes(error?.message))throw Error(error.message);
  throw Error('tenant_storage_unavailable');
 });
 let closed=false;
 async function close(){if(closed)return;closed=true;await pool.end().catch(()=>{});}
 return {ready,kind:'tenant-postgres',setMonitoring:store.setMonitoring,
  async check(){await ready;await pool.query('SELECT 1');},
  async transact(){throw Error('unscoped_tenant_transaction_forbidden');},
  async transactByToken(token,fn){await ready;return store.transactByToken(token,fn);},
  async login(login,password,clinicName){await ready;return store.login(login,password,clinicName);},
  async register(data){await ready;return store.register(data);},close};
}
module.exports={openTenantConnection,checkTenantSchema:checkSchema};
