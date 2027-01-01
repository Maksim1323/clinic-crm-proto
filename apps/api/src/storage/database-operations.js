'use strict';

const {Pool}=require('pg');
const {databaseName}=require('../../../../scripts/prepare-tenant-db');
const {initializeLegacySchema}=require('./transaction-store');
const {initializeTenantSchemaInTransaction,verifyTenantStructure}=require('./tenant-schema');
const {verifyPostgresAndDatabase}=require('./schema-audit');
const {verifyDatabaseReady}=require('./schema-readiness');

const SAFE_CONFIGURATION_ERRORS=new Set([
 'invalid_database_configuration','tenant_database_name_required','database_name_mismatch','database_ssl_required',
 'postgres_version_unsupported','tenant_database_mismatch','legacy_database_required','database_bootstrap_target_not_empty',
 'database_migration_source_required','unsupported_tenant_schema','unsupported_relational_schema_migration',
 'unsupported_relational_schema','unsupported_crm_schema','unsupported_clinic_state','legacy_state_missing',
 'legacy_mirror_out_of_sync','legacy_json_roundtrip_mismatch','legacy_backup_missing','tenant_database_configuration_required'
]);
function configuration(env){
 if(!env||typeof env.DATABASE_URL!=='string'||!env.DATABASE_URL)throw Error('invalid_database_configuration');
 const name=databaseName(env.DATABASE_URL);
 if(typeof env.TENANT_DATABASE_NAME!=='string'||env.TENANT_DATABASE_NAME!==name)throw Error('database_name_mismatch');
 let url;try{url=new URL(env.DATABASE_URL);}catch(_){throw Error('invalid_database_configuration');}
 const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname.toLowerCase());
 const sslmode=url.searchParams.get('sslmode');
 if(!local&&!['require','verify-ca','verify-full'].includes(sslmode))throw Error('database_ssl_required');
 return {databaseName:name,databaseUrl:env.DATABASE_URL};
}
function createDatabasePool(env,dependencies={}){
 const {databaseName:expectedDatabase,databaseUrl}=configuration(env),PoolClass=dependencies.PoolClass||Pool;
 const pool=new PoolClass({connectionString:databaseUrl,max:2,connectionTimeoutMillis:10000});
 pool.on('error',()=>{});
 return {pool,databaseName:expectedDatabase};
}
async function catalog(client,expectedDatabase){
 const server=await verifyPostgresAndDatabase(client,expectedDatabase);
 const result=await client.query("SELECT to_regclass('public.clinic_state') AS clinic_state,to_regnamespace('crm_v2') AS crm_v2,to_regclass('crm_v2.schema_migrations') AS crm_migration_history,to_regnamespace('crm_tenant') AS crm_tenant,to_regclass('crm_tenant.schema_version') AS tenant_version,to_regclass('crm_tenant.schema_migrations') AS tenant_migration_history,EXISTS (SELECT 1 FROM pg_class AS relation_row JOIN pg_namespace AS namespace_row ON namespace_row.oid=relation_row.relnamespace WHERE relation_row.relkind IN ('r','p','v','m','f','S') AND namespace_row.nspname NOT IN ('pg_catalog','information_schema','crm_tenant') AND namespace_row.nspname NOT LIKE 'pg_toast%' AND namespace_row.nspname NOT LIKE 'pg_temp_%') AS other_relations,EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','public','crm_v2','crm_tenant') AND nspname NOT LIKE 'pg_%') AS other_schemas");
 if(result.rowCount!==1)throw Error('tenant_database_mismatch');
 return {server,...result.rows[0]};
}
async function readOnly(pool,fn){
 const client=await pool.connect();
 try{await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const value=await fn(client);await client.query('COMMIT');return value;}
 catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
async function checkDatabase(pool,expectedDatabase){
 return readOnly(pool,client=>verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase:true,deep:true}));
}
async function emptyTenantTarget(client){
 const counts=await client.query(`SELECT
  (SELECT count(*)::integer FROM crm_tenant.organizations) AS organizations,
  (SELECT count(*)::integer FROM crm_tenant.logins) AS logins,
  (SELECT count(*)::integer FROM crm_tenant.sessions) AS sessions`);
 return Object.values(counts.rows[0]).every(value=>value===0);
}
async function bootstrapDatabase(pool,expectedDatabase){
 const client=await pool.connect();let transactionOpen=false;
 try{
  await client.query('BEGIN');transactionOpen=true;
  // Keep bootstrap's two advisory-lock order consistent with the legacy store
  // and the tenant preparer. Both locks are transaction-scoped.
  await client.query('SELECT pg_advisory_xact_lock(735812760)');
  await client.query('SELECT pg_advisory_xact_lock(735812761)');
  const before=await catalog(client,expectedDatabase);
  if(before.clinic_state&&before.crm_v2&&before.crm_tenant){
   const report=await verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase:true,deep:true});
   await client.query('COMMIT');transactionOpen=false;
   return {status:'already_bootstrapped',database_changed:false,applied:{crmV2:0,tenant:0},report};
  }
  const isTenantOnly=!before.clinic_state&&!before.crm_v2&&before.crm_tenant&&!before.other_relations&&!before.other_schemas;
  const isEmpty=!before.clinic_state&&!before.crm_v2&&!before.crm_tenant&&!before.other_relations&&!before.other_schemas;
  if(!isEmpty&&!isTenantOnly)throw Error('database_bootstrap_target_not_empty');
  let tenantResult={applied:0},legacyResult;
  if(isTenantOnly){
   if(!await emptyTenantTarget(client))throw Error('database_bootstrap_target_not_empty');
   tenantResult=await initializeTenantSchemaInTransaction(client,expectedDatabase,{sharedExistingDatabase:false});
  }
  legacyResult=await initializeLegacySchema(client);
  const sharedTenant=await initializeTenantSchemaInTransaction(client,expectedDatabase,{sharedExistingDatabase:true});
  if(!isTenantOnly)tenantResult=sharedTenant;
  const report=await verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase:true,deep:true});
  await client.query('COMMIT');transactionOpen=false;
  return {status:isTenantOnly?'resumed':'bootstrapped',database_changed:true,applied:{crmV2:legacyResult?.relationalMigration?.applied||0,tenant:tenantResult.applied||0},report};
 }catch(error){if(transactionOpen)await client.query('ROLLBACK').catch(()=>{});throw error;}
 finally{client.release();}
}
async function migrateDatabase(pool,expectedDatabase){
 const client=await pool.connect();let transactionOpen=false;
 try{
  await client.query('BEGIN');transactionOpen=true;
  await client.query('SELECT pg_advisory_xact_lock(735812760)');
  await client.query('SELECT pg_advisory_xact_lock(735812761)');
  const before=await catalog(client,expectedDatabase);
  if(!before.clinic_state)throw Error('database_migration_source_required');
  const legacyResult=await initializeLegacySchema(client);
  const tenantResult=await initializeTenantSchemaInTransaction(client,expectedDatabase,{sharedExistingDatabase:true});
  const report=await verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase:true,deep:true});
  const changed=!!(legacyResult?.relationalMigration?.applied||tenantResult.applied||tenantResult.baselineRecorded);
  await client.query('COMMIT');transactionOpen=false;
  return {status:changed?'migrations_applied':'already_current',database_changed:changed,applied:{crmV2:legacyResult?.relationalMigration?.applied||0,tenant:tenantResult.applied||0,tenantBaselineRecorded:tenantResult.baselineRecorded===true},report};
 }catch(error){if(transactionOpen)await client.query('ROLLBACK').catch(()=>{});throw error;}
 finally{client.release();}
}
async function previewDatabase(pool,expectedDatabase){
 return readOnly(pool,async client=>{
  const state=await catalog(client,expectedDatabase);
  const checks={postgres18_7_or_newer_in_18:true,database_name_matches:true,clinicStatePresent:!!state.clinic_state,crmV2Present:!!state.crm_v2,tenantSchemaPresent:!!state.crm_tenant};
  const empty=!state.clinic_state&&!state.crm_v2&&!state.crm_tenant&&!state.other_relations&&!state.other_schemas;
  if(empty)return {status:'bootstrap_required',database_changed:false,postgresVersion:state.server.postgresVersion,checks,plan:['Create clinic_state and the initial CRM relational structures.','Record and verify crm_v2 migration history.','Create and verify all crm_tenant tables, indexes, constraints, and migration history.'],recommendedCommand:'npm run db:bootstrap'};
  const tenantOnly=!state.clinic_state&&!state.crm_v2&&state.crm_tenant&&!state.other_relations&&!state.other_schemas;
  if(tenantOnly){
   try{
    await verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase:false});
    if(await emptyTenantTarget(client))return {status:'bootstrap_resumable',database_changed:false,postgresVersion:state.server.postgresVersion,checks,plan:['Preserve the existing empty crm_tenant schema.','Create clinic_state and the initial CRM relational structures.','Verify both migration histories and the complete schema.'],recommendedCommand:'npm run db:bootstrap'};
   }catch(error){return {status:'blocked',database_changed:false,postgresVersion:state.server.postgresVersion,checks,reason:SAFE_CONFIGURATION_ERRORS.has(error?.message)?error.message:'schema_unavailable'};}
   return {status:'blocked',database_changed:false,postgresVersion:state.server.postgresVersion,checks,reason:'tenant_data_present'};
  }
  if(state.clinic_state){
   try{
    const report=await verifyDatabaseReady(client,expectedDatabase,{sharedExistingDatabase:true,deep:false});
    return {status:'ready',database_changed:false,postgresVersion:report.postgresVersion,checks,plan:[]};
   }catch(error){
    const migrationsMissing=!state.crm_migration_history||!state.tenant_migration_history||!state.crm_v2||!state.crm_tenant;
    if(migrationsMissing)return {status:'migration_required',database_changed:false,postgresVersion:state.server.postgresVersion,checks,reason:SAFE_CONFIGURATION_ERRORS.has(error?.message)?error.message:'schema_unavailable',plan:['Apply only supported, checksummed migrations to the existing clinic_state database.','Verify the clinic_state/CRM mirror and tenant schema without moving or deleting data.'],recommendedCommand:'npm run db:migrate'};
    return {status:'blocked',database_changed:false,postgresVersion:state.server.postgresVersion,checks,reason:SAFE_CONFIGURATION_ERRORS.has(error?.message)?error.message:'schema_unavailable'};
   }
  }
  return {status:'blocked',database_changed:false,postgresVersion:state.server.postgresVersion,checks,reason:'database_not_empty_or_unrecognized'};
 });
}
module.exports={SAFE_CONFIGURATION_ERRORS,configuration,createDatabasePool,catalog,checkDatabase,bootstrapDatabase,migrateDatabase,previewDatabase};
