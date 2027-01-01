'use strict';

// Local-only PostgreSQL 18 integration coverage. Every scenario gets a newly
// created *_test database and deliberately leaves it intact; this test never
// drops databases/schemas, truncates, or resets data.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {bootstrapDatabase,migrateDatabase,checkDatabase,previewDatabase}=require('../apps/api/src/storage/database-operations');
const {initializeTenantSchema}=require('../apps/api/src/storage/tenant-store');
const tenantSchema=require('../apps/api/src/storage/tenant-schema');
const relationalMigrations=require('../apps/api/src/storage/schema-migrations');
const {createRuntimeServer}=require('../apps/api/src/server-bootstrap');

const url=process.env.TEST_DATABASE_BOOTSTRAP_URL||'';
const CONFIRM='I_UNDERSTAND_THESE_ARE_LOCAL_EMPTY_TEST_DATABASES';
function localAdminUrl(raw){
 let parsed;try{parsed=new URL(raw);}catch(_){throw Error('TEST_DATABASE_BOOTSTRAP_URL must be a local PostgreSQL URL');}
 if(!['postgres:','postgresql:'].includes(parsed.protocol)||!['localhost','127.0.0.1','[::1]'].includes(parsed.hostname.toLowerCase())||parsed.pathname!=='/postgres'||parsed.search||parsed.hash)throw Error('TEST_DATABASE_BOOTSTRAP_URL must target the local postgres maintenance database without query parameters');
 return parsed;
}
function newDatabaseName(){return `medflow_bootstrap_${process.pid}_${crypto.randomBytes(6).toString('hex')}_test`;}
function connectionUrl(base,name){const value=new URL(base);value.pathname='/'+name;return value.toString();}
async function createDatabase(admin,base,pools){
 const name=newDatabaseName();await admin.query(`CREATE DATABASE "${name}"`);
 const pool=new Pool({connectionString:connectionUrl(base,name),max:6,connectionTimeoutMillis:10000});pool.on('error',()=>{});pools.push(pool);
 return {name,pool,url:connectionUrl(base,name)};
}
async function listen(server){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});}
async function closeServer(server){if(server?.listening)await new Promise(resolve=>server.close(resolve));}
async function request(server,path,method='GET',data){
 const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:data?{'content-type':'application/json'}:{},body:data?JSON.stringify(data):undefined});
 let body;try{body=await response.json();}catch(_){body=null;}
 return {status:response.status,body};
}

test('PostgreSQL 18.7: empty bootstrap, idempotency, migrations, tenant API, readiness, preservation and fail-closed paths',{
 skip:!url
},async t=>{
 assert.equal(process.env.TEST_DATABASE_BOOTSTRAP_CONFIRM,CONFIRM,'the PostgreSQL 18 test requires its local disposable-database confirmation');
 const base=localAdminUrl(url).toString(),admin=new Pool({connectionString:base,max:2,connectionTimeoutMillis:10000}),pools=[];
 t.after(async()=>{await Promise.allSettled([...pools.map(pool=>pool.end()),admin.end()]);});
 const version=await admin.query("SELECT current_setting('server_version') AS version,current_setting('server_version_num')::integer AS version_num");
 assert.match(version.rows[0].version,/^18\.7(?:\.|$)/,'this acceptance test must run against PostgreSQL 18.7');
 assert(Number(version.rows[0].version_num)>=180007&&Number(version.rows[0].version_num)<180008,'the requested PostgreSQL 18.7 minor is required for the integration acceptance run');

 const blank=await createDatabase(admin,base,pools);
 const blankPreview=await previewDatabase(blank.pool,blank.name);
 assert.equal(blankPreview.status,'bootstrap_required');assert.equal(blankPreview.database_changed,false);
 const first=await bootstrapDatabase(blank.pool,blank.name);
 assert.equal(first.status,'bootstrapped');assert.equal(first.database_changed,true);
 assert.deepEqual(first.applied,{crmV2:1,tenant:1});assert.equal(first.report.relationalMigrations.version,1);assert.equal(first.report.tenant.schemaVersion,1);assert.equal(first.report.core.deepMirrorVerified,true);
 const expectedCore=['patients','conversations','messages','tasks','users','card_view_settings','audit_events','state_parts','schema_migrations','migration_meta','migration_backup','roles'];
 const coreTables=await blank.pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='crm_v2' AND table_type='BASE TABLE' ORDER BY table_name");
 assert.deepEqual(coreTables.rows.map(row=>row.table_name).sort(),expectedCore.slice().sort());
 const tenantTables=await blank.pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='crm_tenant' AND table_type='BASE TABLE' ORDER BY table_name");
 assert.deepEqual(tenantTables.rows.map(row=>row.table_name).sort(),['logins','organizations','schema_migrations','schema_version','sessions']);
 const crmHistory=await blank.pool.query('SELECT version,name,checksum FROM crm_v2.schema_migrations ORDER BY version');
 assert.equal(crmHistory.rowCount,1);assert.equal(crmHistory.rows[0].checksum,relationalMigrations.checksum(relationalMigrations.migrations[0]));
 const tenantHistory=await blank.pool.query('SELECT version,name,checksum FROM crm_tenant.schema_migrations ORDER BY version');
 assert.equal(tenantHistory.rowCount,1);assert.equal(tenantHistory.rows[0].checksum,tenantSchema.checksum(tenantSchema.migrations[0]));
 const relations=await blank.pool.query(`SELECT count(*)::integer AS count FROM pg_constraint
  WHERE connamespace='crm_tenant'::regnamespace AND contype='f' AND convalidated`);
 assert.equal(relations.rows[0].count,2);
 const indexes=await blank.pool.query(`SELECT count(*)::integer AS count FROM pg_index index_data
  JOIN pg_class table_row ON table_row.oid=index_data.indrelid JOIN pg_namespace namespace_row ON namespace_row.oid=table_row.relnamespace
  WHERE namespace_row.nspname='crm_tenant' AND index_data.indisvalid AND index_data.indisready`);
 assert.equal(indexes.rows[0].count,7);
 const readyBefore=await checkDatabase(blank.pool,blank.name);assert.equal(readyBefore.core.deepMirrorVerified,true);
 const repeated=await bootstrapDatabase(blank.pool,blank.name);assert.equal(repeated.status,'already_bootstrapped');assert.equal(repeated.database_changed,false);

 const tenantServer=createRuntimeServer({env:{NODE_ENV:'test',CRM_STORAGE_MODE:'tenant',DATABASE_URL:blank.url,TENANT_DATABASE_NAME:blank.name}});
 await tenantServer.ready;await listen(tenantServer);
 t.after(()=>closeServer(tenantServer));
 let health=await request(tenantServer,'/ready');assert.equal(health.status,200);assert.deepEqual(health.body,{status:'ok',mode:'tenant',storage:'tenant-postgres'});
 const registration=await request(tenantServer,'/api/auth/register','POST',{organizationName:'Синтетическая клиника',login:'qa_manager',name:'Synthetic Manager',password:'synthetic-password-18'});
 assert.equal(registration.status,200);assert.equal(registration.body.user.role,'manager');assert.match(registration.body.token,/^[a-zA-Z0-9_-]{43}$/);
 const login=await request(tenantServer,'/api/auth/login','POST',{clinicName:'Синтетическая клиника',login:'qa_manager',password:'synthetic-password-18'});
 assert.equal(login.status,200);assert.equal(login.body.user.login,'qa_manager');
 health=await request(tenantServer,'/ready');assert.equal(health.status,200);
 const userDataBefore=(await blank.pool.query('SELECT id,name,payload,revision FROM crm_tenant.organizations ORDER BY id')).rows;
 const registeredLoginsBefore=(await blank.pool.query('SELECT login,organization_id,user_id FROM crm_tenant.logins ORDER BY login')).rows;
 const registeredSessionsBefore=(await blank.pool.query('SELECT token_hash,organization_id,user_id FROM crm_tenant.sessions ORDER BY token_hash')).rows;
 const rerunAfterUse=await bootstrapDatabase(blank.pool,blank.name);assert.equal(rerunAfterUse.status,'already_bootstrapped');assert.equal(rerunAfterUse.database_changed,false);
 assert.deepEqual((await blank.pool.query('SELECT id,name,payload,revision FROM crm_tenant.organizations ORDER BY id')).rows,userDataBefore);
 assert.deepEqual((await blank.pool.query('SELECT login,organization_id,user_id FROM crm_tenant.logins ORDER BY login')).rows,registeredLoginsBefore);
 assert.deepEqual((await blank.pool.query('SELECT token_hash,organization_id,user_id FROM crm_tenant.sessions ORDER BY token_hash')).rows,registeredSessionsBefore);
 assert.equal((await checkDatabase(blank.pool,blank.name)).core.deepMirrorVerified,true);
 await closeServer(tenantServer);

 const tenantOnly=await createDatabase(admin,base,pools);
 const tenantPreparation=await initializeTenantSchema(tenantOnly.pool,tenantOnly.name);
 assert.equal(tenantPreparation.applied,1);
 const resumed=await bootstrapDatabase(tenantOnly.pool,tenantOnly.name);
 assert.equal(resumed.status,'resumed');assert.equal(resumed.applied.crmV2,1);assert.equal(resumed.report.core.deepMirrorVerified,true);

 const legacy=await createDatabase(admin,base,pools);
 const original={updates:[7],conversations:{'synthetic-chat':{id:'synthetic-chat',name:'Synthetic',mode:'waiting',messages:[{id:'m1',text:'Synthetic only'}],patient:{name:'Example'}}},sends:{},manualPatients:{patient_1:{id:'patient_1',name:'Synthetic Patient',phone:'0000000000'}},manualTasks:{task_1:{id:'task_1',title:'Synthetic follow-up',patientId:'patient_1',done:false}},futureCompatibilityField:{keep:['exact',18,null]}};
 await legacy.pool.query('CREATE TABLE public.clinic_state (id integer PRIMARY KEY CHECK (id=1),payload jsonb NOT NULL)');
 await legacy.pool.query('INSERT INTO public.clinic_state(id,payload) VALUES(1,$1::jsonb)',[JSON.stringify(original)]);
 const migrated=await migrateDatabase(legacy.pool,legacy.name);
 assert.equal(migrated.status,'migrations_applied');assert.equal(migrated.database_changed,true);assert.equal(migrated.applied.crmV2,1);assert.equal(migrated.applied.tenant,1);
 assert.deepEqual((await legacy.pool.query('SELECT payload FROM public.clinic_state WHERE id=1')).rows[0].payload,original);
 assert.deepEqual((await legacy.pool.query('SELECT payload FROM crm_v2.migration_backup WHERE id=1')).rows[0].payload,original);
 assert.deepEqual((await legacy.pool.query('SELECT payload FROM crm_v2.state_parts WHERE record_key=\'root\'')).rows[0].payload.extra.futureCompatibilityField,original.futureCompatibilityField);
 assert.equal((await checkDatabase(legacy.pool,legacy.name)).core.deepMirrorVerified,true);
 const migratedAgain=await migrateDatabase(legacy.pool,legacy.name);assert.equal(migratedAgain.status,'already_current');assert.equal(migratedAgain.database_changed,false);
 assert.deepEqual((await legacy.pool.query('SELECT payload FROM public.clinic_state WHERE id=1')).rows[0].payload,original);

 const occupied=await createDatabase(admin,base,pools);
 await occupied.pool.query('CREATE TABLE public.synthetic_sentinel (value text PRIMARY KEY)');
 await occupied.pool.query("INSERT INTO public.synthetic_sentinel(value) VALUES('keep-this-row')");
 const occupiedPreview=await previewDatabase(occupied.pool,occupied.name);assert.equal(occupiedPreview.status,'blocked');assert.equal(occupiedPreview.database_changed,false);
 await assert.rejects(bootstrapDatabase(occupied.pool,occupied.name),/database_bootstrap_target_not_empty/);
 assert.equal((await occupied.pool.query('SELECT value FROM public.synthetic_sentinel')).rows[0].value,'keep-this-row');
 assert.equal((await occupied.pool.query("SELECT to_regclass('public.clinic_state') AS state,to_regnamespace('crm_v2') AS crm,to_regnamespace('crm_tenant') AS tenant")).rows[0].state,null);

 const drift=await createDatabase(admin,base,pools);
 await bootstrapDatabase(drift.pool,drift.name);
 const originalState=(await drift.pool.query('SELECT payload FROM public.clinic_state WHERE id=1')).rows[0].payload;
 await drift.pool.query("UPDATE crm_v2.schema_migrations SET checksum=repeat('0',64) WHERE version=1");
 await assert.rejects(checkDatabase(drift.pool,drift.name),/unsupported_relational_schema_migration/);
 assert.deepEqual((await drift.pool.query('SELECT payload FROM public.clinic_state WHERE id=1')).rows[0].payload,originalState);
 const brokenServer=createRuntimeServer({env:{NODE_ENV:'test',CRM_STORAGE_MODE:'tenant',DATABASE_URL:drift.url,TENANT_DATABASE_NAME:drift.name}});
 const failedStartup=assert.rejects(brokenServer.ready,/unsupported_relational_schema_migration/);
 await listen(brokenServer);t.after(()=>closeServer(brokenServer));
 const notReady=await request(brokenServer,'/ready');assert.equal(notReady.status,503);assert.deepEqual(notReady.body,{status:'not_ready'});
 await failedStartup;await closeServer(brokenServer);
});
