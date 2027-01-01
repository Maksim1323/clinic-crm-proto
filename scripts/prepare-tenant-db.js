'use strict';
// Explicit administrator operation. This is NOT run on deploy or by npm start.
// Never write connection URLs, credentials, or database errors to stdout/stderr.
const {Pool}=require('pg');
const {initializeTenantSchema}=require('../apps/api/src/storage/tenant-store');
function databaseName(raw){
 try{
  const url=new URL(raw);if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname||url.hash||!/^\/[^/]+$/.test(url.pathname))throw Error();
  // Disallow query parameters that pg could use to override host or database.
  const params=[...url.searchParams];if(params.some(([k,v])=>k!=='sslmode'||!['disable','require','verify-ca','verify-full'].includes(v))||params.length>1)throw Error();
  const name=decodeURIComponent(url.pathname.slice(1));if(!name||name.length>63||name.includes('/')||name.includes('\0'))throw Error();return name;
 }catch(_){throw Error('invalid_database_configuration');}
}
async function prepareTenantDatabase(env,dependencies={}){
 if(env.TENANT_PREPARE_CONFIRM!=='CREATE_TENANT_SCHEMA_V1')throw Error('confirmation_required');
 const target=databaseName(env.TENANT_DATABASE_URL),old=databaseName(env.DATABASE_URL);
 if(target===old||env.TENANT_DATABASE_NAME!==target)throw Error('separate_database_required');
 const PoolClass=dependencies.PoolClass||Pool,initialize=dependencies.initialize||initializeTenantSchema;
 const pool=new PoolClass({connectionString:env.TENANT_DATABASE_URL,max:2,connectionTimeoutMillis:10000});
 pool.on('error',()=>{});
 try{await initialize(pool,target);}finally{await pool.end();}
}
if(require.main===module){
 prepareTenantDatabase(process.env).then(()=>console.log('Tenant schema prepared; application mode and active database were not changed.')).catch(e=>{
  const safe=new Set(['confirmation_required','invalid_database_configuration','separate_database_required','separate_empty_database_required','unsupported_tenant_schema']);
  console.error('Tenant schema preparation stopped: '+(safe.has(e?.message)?e.message:'storage_unavailable'));process.exitCode=1;
 });
}
module.exports={prepareTenantDatabase,databaseName};
