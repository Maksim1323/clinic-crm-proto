'use strict';
const {createRuntimeServer}=require('./server-bootstrap');
const port=Number(process.env.PORT)||10000;
let server;try{server=createRuntimeServer();}catch(error){
  const messages={
    storage_mode_required:'Задайте CRM_STORAGE_MODE=tenant после подготовки схемы tenant. CRM_STORAGE_MODE=legacy разрешён только для локальной разработки.',
    invalid_storage_mode:'CRM_STORAGE_MODE должен быть tenant или legacy.',
    legacy_storage_mode_forbidden:'Legacy storage запрещён на Render/production; выберите tenant после безопасной подготовки.',
    tenant_database_url_required:'Для tenant режима задайте DATABASE_URL — PostgreSQL URL выбранной общей базы.',
    tenant_database_name_required:'Для tenant режима задайте TENANT_DATABASE_NAME — точное имя базы из DATABASE_URL.',
    tenant_database_url_not_supported:'Для штатного tenant режима используется DATABASE_URL; TENANT_DATABASE_URL предназначен только для отдельной операции подготовки.',
    legacy_telegram_configuration_removed:'Удалите устаревшие TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET из Environment.',
    tenant_restricted_staff_mode_not_supported:'CRM_STAFF_ACCESS_MODE=restricted пока несовместим с tenant storage.',
    unsafe_tenant_configuration:'Tenant mode не поддерживает глобальную Telegram MTProto-конфигурацию.',
    bot_encryption_key_required:'Для tenant Bot API задайте TENANT_BOT_ENCRYPTION_KEY как 64 шестнадцатеричных символа.'
  };
  const safeReason=/^(?:invalid_staff_access_mode|invalid_staff_password_mode|restricted_staff_access_requires_hash_only_passwords|restricted_staff_mode_requires_single_store|tenant_database_configuration_required|tenant_restricted_staff_mode_not_supported|unsafe_tenant_configuration|bot_encryption_key_required|tenant_bot_registry_unavailable)$/.test(error.message)?error.message:'configuration_unavailable';
  console.error('Запуск остановлен: '+(messages[error.message]||'проверьте конфигурацию сервиса ('+safeReason+').'));
  process.exit(1);
}
server.ready.then(()=>server.listen(port,'0.0.0.0',()=>console.log('Сервис запущен на порту '+port)))
  .catch(error=>{
    if(error.message==='integration_secrets_key_required')console.error('Запуск остановлен: задайте INTEGRATION_SECRETS_KEY — сохранённые настройки интеграций не удалось расшифровать.');
    else {
      const reason=/^(?:invalid_relational_[a-z_]+|relational_[a-z_]+|legacy_state_roundtrip_mismatch|unsupported_relational_schema|restricted_staff_mode_[a-z_]+|tenant_database_mismatch|unsupported_tenant_schema|unsupported_bot_schema|bot_encryption_key_mismatch|tenant_storage_unavailable)$/.test(error.message)?error.message:'storage_unavailable';
      console.error('Запуск остановлен: проверка хранилища или режима доступа не пройдена ('+reason+'). Автоматическое создание или миграция tenant-схемы не выполняется.');
    }
    server.close();process.exitCode=1;
  });
