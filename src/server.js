'use strict';
const {createRuntimeServer}=require('./server-bootstrap');
const {createObservability}=require('./observability/monitor');
const crypto=require('node:crypto');
const writeLog=line=>process.stderr.write(line+'\n');
let observability;
try{observability=createObservability({env:process.env,writeLog});}
catch(_){process.stderr.write(JSON.stringify({timestamp:new Date().toISOString(),level:'error',event:'server_startup_failed',correlation_id:crypto.randomUUID(),error_type:'internal_error',message:'Observability configuration is invalid.'})+'\n');process.exit(1);}
const port=Number(process.env.PORT)||10000;
const startupMessages={
 storage_mode_required:'Задайте CRM_STORAGE_MODE=tenant после подготовки схемы tenant. CRM_STORAGE_MODE=legacy разрешён только для локальной разработки.',
 invalid_storage_mode:'CRM_STORAGE_MODE должен быть tenant или legacy.',
 legacy_storage_mode_forbidden:'Legacy storage запрещён на Render/production; выберите tenant после безопасной подготовки.',
 tenant_database_url_required:'Для tenant режима задайте DATABASE_URL — PostgreSQL URL выбранной общей базы.',
 tenant_database_name_required:'Для tenant режима задайте TENANT_DATABASE_NAME — точное имя базы из DATABASE_URL.',
 tenant_database_url_not_supported:'Для штатного tenant режима используется DATABASE_URL; TENANT_DATABASE_URL предназначен только для отдельной операции подготовки.',
 legacy_telegram_configuration_removed:'Удалите TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET из Environment.',
 tenant_restricted_staff_mode_not_supported:'CRM_STAFF_ACCESS_MODE=restricted пока несовместим с tenant storage.',
 unsafe_tenant_configuration:'Tenant mode не поддерживает глобальную Telegram MTProto-конфигурацию.',
 bot_encryption_key_required:'Для tenant Bot API задайте TENANT_BOT_ENCRYPTION_KEY как 64 шестнадцатеричных символа.'
};
let server;
try{server=createRuntimeServer({observability});}
catch(error){
 const row={timestamp:new Date().toISOString(),level:'error',event:'server_startup_failed',correlation_id:crypto.randomUUID(),error_type:observability.classifyError(error),message:startupMessages[error.message]||'Проверьте конфигурацию сервиса (configuration_unavailable).'};
 writeLog(JSON.stringify(row));process.exit(1);
}
server.ready.then(()=>server.listen(port,'0.0.0.0',()=>observability.log('info','server_started',{port})))
  .catch(_=>{
    writeLog(JSON.stringify({timestamp:new Date().toISOString(),level:'error',event:'server_readiness_failed',correlation_id:crypto.randomUUID(),error_type:'internal_error',message:'Проверка хранилища или режима доступа не пройдена.'}));
    server.close();process.exitCode=1;
  });
