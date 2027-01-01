'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const suites=require('../scripts/test-suites.cjs');

test('test groups partition all test files without hiding provider or PostgreSQL tests',()=>{
 const full=suites.filesFor('full'),unit=suites.filesFor('unit'),providers=suites.filesFor('providers'),integration=suites.filesFor('integration'),database=suites.filesFor('database');
 const groups=[...unit,...providers,...integration,...database];
 assert.equal(new Set(groups).size,groups.length,'each test file belongs to one execution group');
 assert.deepEqual(groups.slice().sort(),full.slice().sort(),'groups cover every test file');
 assert(providers.includes('security-integration.test.cjs'));
 assert(integration.includes('restricted-role-postgres.test.cjs'));
});

test('ordinary suites receive a clean environment with no service credentials or database URLs',()=>{
 const result=suites.safeTestEnvironment({PATH:'/bin',HOME:'/tmp/home',TMPDIR:'/tmp',DATABASE_URL:'postgresql://secret@remote.example/prod',TEST_DATABASE_URL:'postgresql://localhost/prod',GEMINI_API_KEY:'secret',TELEGRAM_BOT_TOKEN:'secret',NODE_OPTIONS:'--require=/tmp/injected.js'});
 assert.deepEqual(result,{PATH:'/bin',HOME:'/tmp/home',TMPDIR:'/tmp',NODE_ENV:'test'});
});

function safeIntegrationEnv(){
 const env={CRM_TEST_POSTGRES_CONFIRM:suites.CONFIRM};
 const databaseNames={
  TEST_ADMIN_JOURNEY_DATABASE_URL:'crm_admin_journey_test',
  TEST_AI_DATABASE_URL:'crm_ai_test',
  TEST_BOOKING_DATABASE_URL:'crm_booking_test',
  TEST_DATABASE_URL:'crm_main_test',
  TEST_MANUAL_DATABASE_URL:'crm_manual_test',
  TEST_MIGRATION_DATABASE_URL:'crm_migration_test',
  TEST_RESTRICTED_POSTGRES_URL:'crm_roles_sandbox',
  TEST_ROLES_DATABASE_URL:'crm_roles_test',
  TEST_ROLE_READINESS_DATABASE_URL:'crm_role_readiness_test',
  TEST_SECURITY_DATABASE_URL:'crm_security_test',
  TEST_SECURITY_RESTORE_DATABASE_URL:'crm_security_restore_test',
  TEST_STAFF_ASSISTANT_DATABASE_URL:'crm_staff_assistant_test',
  TEST_TENANT_MIGRATION_DATABASE_URL:'crm_tenant_migration_test',
  TEST_TELEGRAM_PATIENT_DATABASE_URL:'crm_telegram_patient_test',
  TEST_VAULT_INVENTORY_DATABASE_URL:'crm_vault_inventory_test'
 };
 for(const [name,database] of Object.entries(databaseNames)){
  env[name]=name==='TEST_RESTRICTED_POSTGRES_URL'||name==='TEST_ROLE_READINESS_DATABASE_URL'||name==='TEST_VAULT_INVENTORY_DATABASE_URL'
   ?`postgresql://user@127.0.0.1:55439/${database}`
   :`postgresql://test@127.0.0.1:55439/${database}`;
 }
 return env;
}

test('PostgreSQL suite requires explicit confirmation and all dedicated local databases',()=>{
 const errors=suites.validateIntegrationEnvironment({});
 assert(errors.some(item=>item.includes('CRM_TEST_POSTGRES_CONFIRM')));
 assert(errors.some(item=>item.includes('TEST_ADMIN_JOURNEY_DATABASE_URL')));
 assert(!errors.some(item=>item.includes('postgres://')||item.includes('postgresql://')));
});

test('PostgreSQL preflight accepts only local, distinct test databases and prints no URL values',()=>{
 const env=safeIntegrationEnv();
 assert.deepEqual(suites.validateIntegrationEnvironment(env),[]);
 env.TEST_ADMIN_JOURNEY_DATABASE_URL='postgresql://private-user:private-password@prod.example/production';
 const errors=suites.validateIntegrationEnvironment(env);
 assert(errors.some(item=>item.includes('TEST_ADMIN_JOURNEY_DATABASE_URL')));
 assert(!errors.join('\n').includes('private-user'));
 assert(!errors.join('\n').includes('private-password'));
 assert(!errors.join('\n').includes('prod.example'));
});

test('PostgreSQL 18.7 bootstrap suite accepts only an explicitly confirmed loopback postgres maintenance URL',()=>{
 assert(suites.validateDatabaseBootstrapEnvironment({}).some(item=>item.includes('TEST_DATABASE_BOOTSTRAP_CONFIRM')));
 const safe={TEST_DATABASE_BOOTSTRAP_CONFIRM:suites.DATABASE_BOOTSTRAP_CONFIRM,TEST_DATABASE_BOOTSTRAP_URL:'postgresql://test@127.0.0.1:55439/postgres'};
 assert.deepEqual(suites.validateDatabaseBootstrapEnvironment(safe),[]);
 for(const url of ['postgresql://user:secret@remote.example/postgres','postgresql://user@127.0.0.1/postgres?host=remote.example','postgresql://user@127.0.0.1/production']){
  const errors=suites.validateDatabaseBootstrapEnvironment({...safe,TEST_DATABASE_BOOTSTRAP_URL:url});
  assert(errors.length>0);assert(!errors.join('\n').includes('secret'));assert(!errors.join('\n').includes('remote.example'));
 }
});

test('PostgreSQL preflight rejects database sharing, query overrides, and non-test names',()=>{
 const duplicate=safeIntegrationEnv();duplicate.TEST_AI_DATABASE_URL=duplicate.TEST_ADMIN_JOURNEY_DATABASE_URL;
 assert(suites.validateIntegrationEnvironment(duplicate).some(item=>item.includes('must not share a database')));
 const remoteOverride=safeIntegrationEnv();remoteOverride.TEST_MANUAL_DATABASE_URL+='?host=remote.example';
 assert(suites.validateIntegrationEnvironment(remoteOverride).some(item=>item.includes('TEST_MANUAL_DATABASE_URL')));
 const productionName=safeIntegrationEnv();productionName.TEST_MIGRATION_DATABASE_URL='postgresql://test@127.0.0.1:55439/production';
 assert(suites.validateIntegrationEnvironment(productionName).some(item=>item.includes('TEST_MIGRATION_DATABASE_URL')));
 const wrongTenantName=safeIntegrationEnv();wrongTenantName.TEST_TENANT_MIGRATION_DATABASE_URL='postgresql://test@127.0.0.1:55439/other_tenant_migration_test';
 assert(suites.validateIntegrationEnvironment(wrongTenantName).some(item=>item.includes('TEST_TENANT_MIGRATION_DATABASE_URL')));
});
