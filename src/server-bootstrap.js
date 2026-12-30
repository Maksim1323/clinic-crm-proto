'use strict';

// The only production entrypoint for selecting a storage implementation.
// Tests may inject the factories, but ordinary startup always uses these same
// dependency checks and never falls back from tenant storage to the legacy DB.
const {readConfig}=require('./config');
const {createServer}=require('./app');
const {openTenantConnection}=require('./storage/tenant-connection');

const STORAGE_MODES=Object.freeze(['legacy','tenant']);
function productionLike(env){return !!env.RENDER||String(env.NODE_ENV||'').trim().toLowerCase()==='production';}
function requireTenantConfiguration(env,config){
  if(!config.databaseUrl)throw Error('tenant_database_url_required');
  const name=config.tenantDatabaseName;
  if(typeof name!=='string'||!name.trim()||name!==name.trim()||name.length>63||name.includes('\0'))throw Error('tenant_database_name_required');
  if(env.TENANT_DATABASE_URL)throw Error('tenant_database_url_not_supported');
  if(env.TELEGRAM_BOT_TOKEN||env.TELEGRAM_WEBHOOK_SECRET||env.TELEGRAM_WEBHOOK_BASE_URL||env.TENANT_BOT_ENCRYPTION_KEY)throw Error('legacy_telegram_configuration_removed');
  if(config.telegramApiId||config.telegramApiHash||config.telegramSession)throw Error('unsafe_tenant_configuration');
  if(config.staffAccessMode==='restricted')throw Error('tenant_restricted_staff_mode_not_supported');
  return name;
}
function createRuntimeServer(dependencies={}){
  const env=dependencies.env||process.env,config=readConfig(env);
  if(!config.storageMode)throw Error('storage_mode_required');
  if(!STORAGE_MODES.includes(config.storageMode))throw Error('invalid_storage_mode');
  const createApplication=dependencies.createApplication||createServer;
  const applicationOptions=dependencies.observability?{env,observability:dependencies.observability}:{env};
  if(config.storageMode==='legacy'){
    if(productionLike(env))throw Error('legacy_storage_mode_forbidden');
    const server=createApplication(applicationOptions);server.storageMode='legacy';return server;
  }
  const tenantDatabaseName=requireTenantConfiguration(env,config);
  const connectTenant=dependencies.openTenantConnection||openTenantConnection;
  const tenantStore=connectTenant({
    databaseUrl:config.databaseUrl,
    expectedDatabase:tenantDatabaseName,
    legacyDatabaseName:tenantDatabaseName,
    sharedExistingDatabase:true
  });
  try{
    const server=createApplication({...applicationOptions,tenantStore});server.storageMode='tenant';return server;
  }catch(error){
    try{Promise.resolve(tenantStore?.close?.()).catch(()=>{});}catch(_){}
    throw error;
  }
}
module.exports={STORAGE_MODES,productionLike,requireTenantConfiguration,createRuntimeServer};
