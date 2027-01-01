'use strict';

// Explicit database operations. None of these commands is invoked by npm start
// or the Render runtime. Connection details and server errors are never logged.
const {createDatabasePool,checkDatabase,bootstrapDatabase,migrateDatabase,previewDatabase,SAFE_CONFIGURATION_ERRORS}=require('../apps/api/src/storage/database-operations');
const CONFIRMATIONS=Object.freeze({
 bootstrap:'CREATE_MEDFLOW_TENANT_DATABASE_V1',
 migrate:'APPLY_MEDFLOW_DATABASE_MIGRATIONS_V1'
});
function safeSummary(operation,result){
 const report=result.report||(result.core?result:null);
 return {
  operation,
  status:result.status,
  database_changed:result.database_changed,
  ...(result.applied?{applied:result.applied}:{}),
  postgres_version:report?.postgresVersion||result.postgresVersion||null,
  ...(result.checks?{checks:result.checks}:{}),
  ...(result.plan?{plan:result.plan}:{}),
  ...(result.recommendedCommand?{recommended_command:result.recommendedCommand}:{}),
  ...(result.reason?{reason:result.reason}:{}),
  ...(report?{verified:{core_tables:report.core.tables,core_columns:report.core.columns,relational_migrations:report.relationalMigrations.version,tenant_schema_version:report.tenant.schemaVersion,tenant_migration_history:report.tenant.appliedMigrations,validated_tenant_constraints:report.tenant.validatedConstraints,validated_tenant_indexes:report.tenant.validatedIndexes,validated_foreign_keys:report.tenant.validatedForeignKeys,deep_legacy_mirror_check:report.core.deepMirrorVerified}}:{})
 };
}
async function run(operation,env=process.env,dependencies={}){
 if(!['check','preview','bootstrap','migrate'].includes(operation))throw Error('unknown_database_operation');
 if(CONFIRMATIONS[operation]&&env.MEDFLOW_DATABASE_CONFIRM!==CONFIRMATIONS[operation])throw Error('confirmation_required');
 const poolFactory=dependencies.createDatabasePool||createDatabasePool;
 const {pool,databaseName}=poolFactory(env,{PoolClass:dependencies.PoolClass});
 try{
  const operations={
   check:dependencies.checkDatabase||checkDatabase,
   preview:dependencies.previewDatabase||previewDatabase,
   bootstrap:dependencies.bootstrapDatabase||bootstrapDatabase,
   migrate:dependencies.migrateDatabase||migrateDatabase
  };
  const result=await operations[operation](pool,databaseName);
  const output=safeSummary(operation,{...result,status:operation==='check'?'ready':result.status,database_changed:operation==='check'?false:result.database_changed});
  const write=dependencies.writeOutput||((value)=>process.stdout.write(value));
  write(JSON.stringify(output,null,2)+'\n');
  if(operation==='preview'&&result.status==='blocked')process.exitCode=2;
  return output;
 }finally{await pool.end();}
}
if(require.main===module){
 run(process.argv[2]).catch(error=>{
  const code=SAFE_CONFIGURATION_ERRORS.has(error?.message)||['confirmation_required','unknown_database_operation'].includes(error?.message)?error.message:'database_operation_failed';
  process.stderr.write('Database operation stopped: '+code+'\n');process.exitCode=1;
 });
}
module.exports={CONFIRMATIONS,safeSummary,run};
