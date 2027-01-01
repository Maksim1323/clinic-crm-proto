'use strict';
// Explicit staging-only administrator command. Never run on deploy/startup.
// Write actions also require an operator attesting to a complete writer freeze.
const {Pool}=require('pg');
const migration=require('../apps/api/src/storage/tenant-migration');
const STAGING_CONFIRM='I_CONFIRM_THIS_IS_A_DISPOSABLE_STAGING_DATABASE';
const FREEZE_CONFIRM='ALL_APP_AND_WORKER_WRITERS_STOPPED';
const ACTION_CONFIRM=Object.freeze({
 migrate:'APPLY_TENANT_MIGRATION_V1',
 rollback:'ROLLBACK_TENANT_MIGRATION_V1',
 'forward-fix':'FORWARD_FIX_TENANT_MIGRATION_V1'
});
function databaseName(raw){
 try{
  const url=new URL(raw);
  if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||url.hash||!/^\/[^/]+$/.test(url.pathname))throw Error();
  const params=[...url.searchParams];
  if(params.length>1||params.some(([key,value])=>key!=='sslmode'||!['disable','require','verify-ca','verify-full'].includes(value)))throw Error();
  const name=decodeURIComponent(url.pathname.slice(1));
  if(!name||name.length>63||name.includes('/')||name.includes('\0'))throw Error();
  return name;
 }catch(_){throw Error('invalid_database_configuration');}
}
function isStagingName(name){return /(?:^|[_-])(staging|stage|test)$/i.test(name);}
function configuration(env){
 const action=env.TENANT_MIGRATION_ACTION||'dry-run';
 if(!['dry-run','migrate','rollback','forward-fix'].includes(action))throw Error('invalid_action');
 if(typeof env.DATABASE_URL!=='string'||!env.DATABASE_URL)throw Error('database_url_required');
 if(env.TENANT_DATABASE_URL)throw Error('tenant_database_url_not_supported');
 const name=databaseName(env.DATABASE_URL);
 if(env.TENANT_DATABASE_NAME!==name)throw Error('tenant_database_name_mismatch');
 const mapping=migration.validateMapping({organizationId:env.TENANT_MIGRATION_ORGANIZATION_ID,organizationName:env.TENANT_MIGRATION_ORGANIZATION_NAME});
 if(!isStagingName(name)||env.TENANT_MIGRATION_STAGING_CONFIRM!==STAGING_CONFIRM)throw Error('staging_database_required');
 if(action!=='dry-run'){
  if(env.TENANT_MIGRATION_CONFIRM!==ACTION_CONFIRM[action])throw Error('confirmation_required');
  if(env.TENANT_MIGRATION_FREEZE_CONFIRM!==FREEZE_CONFIRM)throw Error('writer_freeze_confirmation_required');
 }
 return {action,name,mapping};
}
async function run(env,deps={}){
 const config=configuration(env),PoolClass=deps.PoolClass||Pool,pool=new PoolClass({connectionString:env.DATABASE_URL,max:2,connectionTimeoutMillis:10000});
 pool.on('error',()=>{});
 const options={databaseName:config.name,...config.mapping};
 try{
  if(config.action==='dry-run')return await migration.dryRun(pool,options);
  if(config.action==='migrate')return await migration.migrate(pool,options);
  if(config.action==='rollback')return await migration.rollback(pool,options);
  return await migration.forwardFix(pool,options);
 }finally{await pool.end();}
}
const SAFE_ERRORS=new Set([
 'invalid_action','database_url_required','tenant_database_url_not_supported','invalid_database_configuration','tenant_database_name_mismatch','staging_database_required','confirmation_required','writer_freeze_confirmation_required',
 'invalid_organization_id','invalid_organization_name','tenant_database_mismatch','unsupported_tenant_schema','legacy_state_missing','legacy_mirror_out_of_sync','legacy_json_roundtrip_mismatch','unsupported_migration_control',
 'tenant_reconciliation_failed','rollback_reconciliation_failed','forward_fix_reconciliation_failed','legacy_source_changed_during_migration','legacy_source_changed_during_forward_fix','migration_control_changed'
]);
async function main(env=process.env,deps={}){
 try{
  const report=await run(env,deps);console.log(JSON.stringify(report,null,2));if(report.status==='conflict')process.exitCode=1;return report;
 }catch(error){
  console.error('Tenant migration rehearsal stopped: '+(SAFE_ERRORS.has(error?.message)?error.message:'storage_unavailable'));
  process.exitCode=1;return null;
 }
}
if(require.main===module)main();
module.exports={STAGING_CONFIRM,FREEZE_CONFIRM,ACTION_CONFIRM,databaseName,isStagingName,configuration,run,main};
