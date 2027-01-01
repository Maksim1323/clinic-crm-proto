'use strict';
// Explicit administrative operation only. Not invoked by deploy or npm start.
// Adds crm_tenant alongside the existing legacy tables, not a new database.
const {Pool}=require('pg');
const {databaseName}=require('./prepare-tenant-db');
const {initializeTenantSchema}=require('../apps/api/src/storage/tenant-store');
async function prepareSharedTenantSchema(env,dependencies={}){
 if(env.TENANT_PREPARE_CONFIRM!=='PREPARE_SHARED_TENANT_SCHEMA_V1')throw Error('confirmation_required');
 const name=databaseName(env.DATABASE_URL);
 if(typeof env.TENANT_DATABASE_NAME!=='string'||env.TENANT_DATABASE_NAME!==name)throw Error('tenant_database_confirmation_required');
 const PoolClass=dependencies.PoolClass||Pool,initialize=dependencies.initialize||initializeTenantSchema;
 const pool=new PoolClass({connectionString:env.DATABASE_URL,max:2,connectionTimeoutMillis:10000});pool.on('error',()=>{});
 try{await initialize(pool,name,{sharedExistingDatabase:true});}finally{await pool.end();}
}
if(require.main===module){prepareSharedTenantSchema(process.env).then(()=>console.log('Tenant schema prepared. Legacy data and application mode were not changed.')).catch(e=>{
 const safe=new Set(['confirmation_required','invalid_database_configuration','tenant_database_confirmation_required','tenant_database_mismatch','legacy_database_required','unsupported_tenant_schema']);
 console.error('Shared tenant schema preparation stopped: '+(safe.has(e?.message)?e.message:'storage_unavailable'));process.exitCode=1;
});}
module.exports={prepareSharedTenantSchema};
