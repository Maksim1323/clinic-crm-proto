'use strict';
// Explicit additive operation only. Never called by deploy or normal startup.
// Do not print database URLs, encryption keys, bot tokens or provider errors.
const {Pool}=require('pg');
const {databaseName}=require('./prepare-tenant-db');
const {initializeBotSchema}=require('../src/storage/tenant-bot-registry');
const {keyFromEnv}=require('../src/storage/tenant-bot-crypto');
async function prepareTenantBotSchema(env,dependencies={}){
 if(env.TENANT_BOT_PREPARE_CONFIRM!=='PREPARE_TENANT_BOT_SCHEMA_V2')throw Error('confirmation_required');
 const name=databaseName(env.DATABASE_URL);
 if(typeof env.TENANT_DATABASE_NAME!=='string'||env.TENANT_DATABASE_NAME!==name)throw Error('tenant_database_confirmation_required');
 const key=keyFromEnv(env.TENANT_BOT_ENCRYPTION_KEY);
 const PoolClass=dependencies.PoolClass||Pool,initialize=dependencies.initialize||initializeBotSchema;
 const pool=new PoolClass({connectionString:env.DATABASE_URL,max:2,connectionTimeoutMillis:10000});pool.on('error',()=>{});
 try{await initialize(pool,key);}finally{await pool.end();}
}
if(require.main===module){prepareTenantBotSchema(process.env).then(()=>console.log('Tenant bot schema prepared. No webhook was configured and the active application mode was not changed.')).catch(e=>{
 const safe=new Set(['confirmation_required','invalid_database_configuration','tenant_database_confirmation_required','bot_encryption_key_required','unsupported_tenant_schema','unsupported_bot_schema','bot_encryption_key_mismatch']);
 console.error('Tenant bot schema preparation stopped: '+(safe.has(e?.message)?e.message:'storage_unavailable'));process.exitCode=1;
});}
module.exports={prepareTenantBotSchema};
