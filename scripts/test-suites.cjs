'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');

const ROOT=path.resolve(__dirname,'..');
const TEST_DIR=path.join(ROOT,'tests');
const CONFIRM='I_UNDERSTAND_THESE_ARE_LOCAL_DISPOSABLE_TEST_DATABASES';
const DATABASE_TESTS=Object.freeze({
 'admin-journey-postgres.test.cjs':['TEST_ADMIN_JOURNEY_DATABASE_URL'],
 'ai-settings-postgres.test.cjs':['TEST_AI_DATABASE_URL'],
 'booking-change-postgres.test.cjs':['TEST_BOOKING_DATABASE_URL'],
 'identity-postgres.test.cjs':['TEST_ROLES_DATABASE_URL'],
 'manual-postgres.test.cjs':['TEST_MANUAL_DATABASE_URL'],
 'postgres.test.cjs':['TEST_DATABASE_URL'],
 'relational-migration.test.cjs':['TEST_MIGRATION_DATABASE_URL'],
 'restricted-role-postgres.test.cjs':['TEST_RESTRICTED_POSTGRES_URL'],
 'role-readiness-postgres.test.cjs':['TEST_ROLE_READINESS_DATABASE_URL'],
 'security-backup-postgres.test.cjs':['TEST_SECURITY_DATABASE_URL','TEST_SECURITY_RESTORE_DATABASE_URL'],
 'staff-assistant-postgres.test.cjs':['TEST_STAFF_ASSISTANT_DATABASE_URL'],
 'tenant-migration-postgres.test.cjs':['TEST_TENANT_MIGRATION_DATABASE_URL'],
 'telegram-patient-postgres.test.cjs':['TEST_TELEGRAM_PATIENT_DATABASE_URL'],
 'vault-inventory-postgres.test.cjs':['TEST_VAULT_INVENTORY_DATABASE_URL']
});
const DATABASE_BOOTSTRAP_TEST='database-bootstrap-postgres.test.cjs';
const DATABASE_BOOTSTRAP_CONFIRM='I_UNDERSTAND_THESE_ARE_LOCAL_EMPTY_TEST_DATABASES';
const PROVIDER_TESTS=Object.freeze([
 'channel-adapters.test.cjs',
 'channel-resume.test.cjs',
 'channel-routes.test.cjs',
 'channel-ui.test.cjs',
 'external-schedule.test.cjs',
 'external-schedule-api.test.cjs',
 'external-schedule-ui.test.cjs',
 'integration-settings.test.cjs',
 'integration-smoke-telegram-user.test.cjs',
 'security-integration.test.cjs',
 'telegram-user-account.test.cjs',
 'telegram-user-routes.test.cjs'
]);
const DATABASE_ENV_NAMES=Object.freeze([...new Set(Object.values(DATABASE_TESTS).flat())].sort());
const EXACT_DATABASES=Object.freeze({
 TEST_BOOKING_DATABASE_URL:'crm_booking_test',
 TEST_RESTRICTED_POSTGRES_URL:'crm_roles_sandbox',
 TEST_ROLE_READINESS_DATABASE_URL:'crm_role_readiness_test',
 TEST_TENANT_MIGRATION_DATABASE_URL:'crm_tenant_migration_test',
 TEST_VAULT_INVENTORY_DATABASE_URL:'crm_vault_inventory_test'
});

function discoverTests(){
 return fs.readdirSync(TEST_DIR).filter(name=>name.endsWith('.test.cjs')).sort();
}
function filesFor(group,allFiles=discoverTests()){
 const database=new Set([...Object.keys(DATABASE_TESTS),DATABASE_BOOTSTRAP_TEST]);
 const providers=new Set(PROVIDER_TESTS);
 if(group==='full')return allFiles.slice().sort();
 if(group==='unit')return allFiles.filter(name=>!database.has(name)&&!providers.has(name)).sort();
 if(group==='providers')return PROVIDER_TESTS.filter(name=>allFiles.includes(name)).sort();
 if(group==='integration')return Object.keys(DATABASE_TESTS).filter(name=>allFiles.includes(name)).sort();
 if(group==='database')return allFiles.includes(DATABASE_BOOTSTRAP_TEST)?[DATABASE_BOOTSTRAP_TEST]:[];
 throw Error('unknown_test_group');
}
function safeTestEnvironment(source=process.env){
 const env={};
 for(const name of ['PATH','HOME','TMPDIR','TMP','TEMP','TZ','CI'])if(typeof source[name]==='string')env[name]=source[name];
 env.NODE_ENV='test';
 return env;
}
function validateDatabaseUrl(name,value){
 let url;
 try{url=new URL(value);}catch(_){return 'must be a valid local PostgreSQL URL';}
 if(!['postgres:','postgresql:'].includes(url.protocol))return 'must use PostgreSQL';
 if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname.toLowerCase()))return 'must use loopback only';
 if(url.search||url.hash)return 'must not contain query parameters or a fragment';
 let database;
 try{database=decodeURIComponent(url.pathname.slice(1));}catch(_){return 'must contain a valid database name';}
 if(!database)return 'must contain a database name';
 if(EXACT_DATABASES[name]&&database!==EXACT_DATABASES[name])return `must use the dedicated ${EXACT_DATABASES[name]} database`;
 if(name==='TEST_RESTRICTED_POSTGRES_URL'&&value!=='postgresql://user@127.0.0.1:55439/crm_roles_sandbox')return 'must use the fixed local role sandbox URL';
 if(name==='TEST_ROLE_READINESS_DATABASE_URL'&&value!=='postgresql://user@127.0.0.1:55439/crm_role_readiness_test')return 'must use the fixed local role-readiness test URL';
 if(name==='TEST_VAULT_INVENTORY_DATABASE_URL'&&value!=='postgresql://user@127.0.0.1:55439/crm_vault_inventory_test')return 'must use the fixed local vault-inventory test URL';
 if(name==='TEST_SECURITY_RESTORE_DATABASE_URL'&&!database.endsWith('_restore_test'))return 'must use a dedicated *_restore_test database';
 if(!EXACT_DATABASES[name]&&!database.endsWith('_test')&&!database.endsWith('_restore_test'))return 'database name must end in _test';
 return '';
}
function validateDatabaseBootstrapEnvironment(source=process.env){
 const errors=[];
 if(source.TEST_DATABASE_BOOTSTRAP_CONFIRM!==DATABASE_BOOTSTRAP_CONFIRM)errors.push(`Set TEST_DATABASE_BOOTSTRAP_CONFIRM=${DATABASE_BOOTSTRAP_CONFIRM} to acknowledge this local PostgreSQL 18.7 test will create new databases and leave them intact.`);
 let url;
 try{url=new URL(source.TEST_DATABASE_BOOTSTRAP_URL||'');}catch(_){errors.push('TEST_DATABASE_BOOTSTRAP_URL must be a valid local PostgreSQL URL.');return errors;}
 if(!['postgres:','postgresql:'].includes(url.protocol))errors.push('TEST_DATABASE_BOOTSTRAP_URL must use PostgreSQL.');
 if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname.toLowerCase()))errors.push('TEST_DATABASE_BOOTSTRAP_URL must use loopback only.');
 if(url.pathname!=='/postgres')errors.push('TEST_DATABASE_BOOTSTRAP_URL must use the postgres maintenance database.');
 if(url.search||url.hash)errors.push('TEST_DATABASE_BOOTSTRAP_URL must not contain query parameters or a fragment.');
 return errors;
}
function validateIntegrationEnvironment(source=process.env){
 const errors=[];
 if(source.CRM_TEST_POSTGRES_CONFIRM!==CONFIRM)errors.push(`Set CRM_TEST_POSTGRES_CONFIRM=${CONFIRM} to acknowledge that these local databases are disposable and may be reset.`);
 const missing=DATABASE_ENV_NAMES.filter(name=>!source[name]);
 if(missing.length)errors.push('Missing dedicated local database variables: '+missing.join(', '));
 const locations=new Map();
 for(const name of DATABASE_ENV_NAMES){
  const value=source[name];if(!value)continue;
  const issue=validateDatabaseUrl(name,value);if(issue){errors.push(`${name} ${issue}.`);continue;}
  const url=new URL(value),database=decodeURIComponent(url.pathname.slice(1)),key=`${url.hostname.toLowerCase()}:${url.port||'5432'}/${database}`;
  if(locations.has(key))errors.push(`${name} must not share a database with ${locations.get(key)}; these tests may run concurrently and reset state.`);
  else locations.set(key,name);
 }
 return errors;
}
function run(group,source=process.env){
 let env=safeTestEnvironment(source);
 if(group==='integration'){
  const errors=validateIntegrationEnvironment(source);
  if(errors.length){console.error('PostgreSQL integration suite was not started:');for(const error of errors)console.error('- '+error);return 2;}
  for(const name of DATABASE_ENV_NAMES)env[name]=source[name];
 }
 if(group==='database'){
  const errors=validateDatabaseBootstrapEnvironment(source);
  if(errors.length){console.error('PostgreSQL 18.7 database suite was not started:');for(const error of errors)console.error('- '+error);return 2;}
  env.TEST_DATABASE_BOOTSTRAP_URL=source.TEST_DATABASE_BOOTSTRAP_URL;
  env.TEST_DATABASE_BOOTSTRAP_CONFIRM=source.TEST_DATABASE_BOOTSTRAP_CONFIRM;
 }
 let files;
 try{files=filesFor(group);}catch(_){console.error('Usage: node scripts/test-suites.cjs <full|unit|providers|integration|database>');return 2;}
 if(!files.length){console.error('No test files found for this group.');return 2;}
 const result=spawnSync(process.execPath,['--test','--test-concurrency=4',...files.map(name=>path.join(TEST_DIR,name))],{cwd:ROOT,env,stdio:'inherit'});
 if(result.error){console.error('Could not start Node test runner:',result.error.message);return 1;}
 return Number.isInteger(result.status)?result.status:1;
}

if(require.main===module)process.exitCode=run(process.argv[2]||'full');
module.exports={CONFIRM,DATABASE_TESTS,DATABASE_ENV_NAMES,DATABASE_BOOTSTRAP_TEST,DATABASE_BOOTSTRAP_CONFIRM,PROVIDER_TESTS,discoverTests,filesFor,safeTestEnvironment,validateDatabaseUrl,validateDatabaseBootstrapEnvironment,validateIntegrationEnvironment,run};
