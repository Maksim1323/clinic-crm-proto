'use strict';
const {createServer}=require('./app');
const port=Number(process.env.PORT)||10000;
let server;try{server=createServer();}catch(error){const reason=/^(?:invalid_staff_access_mode|invalid_staff_password_mode|restricted_staff_access_requires_hash_only_passwords|restricted_staff_mode_requires_single_store)$/.test(error.message)?error.message:'configuration_unavailable';console.error('Запуск остановлен: проверьте конфигурацию сервиса ('+reason+').');process.exit(1);}
server.ready.then(()=>server.listen(port,'0.0.0.0',()=>console.log('Сервис запущен на порту '+port)))
  .catch(error=>{const reason=/^(?:invalid_relational_[a-z_]+|relational_[a-z_]+|legacy_state_roundtrip_mismatch|unsupported_relational_schema|restricted_staff_mode_[a-z_]+)$/.test(error.message)?error.message:'storage_unavailable';console.error('Запуск остановлен: проверка хранилища или режима доступа не пройдена ('+reason+').');server.close();process.exitCode=1;});
