'use strict';
// destructive integration test: requires a dedicated local *_test database.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {openTransactionStore}=require('../apps/api/src/storage/transaction-store');
const {initializeTenantSchema,createTenantStore}=require('../apps/api/src/storage/tenant-store');
const identity=require('../apps/api/src/workflow/identity');
const migration=require('../apps/api/src/storage/tenant-migration');

const url=process.env.TEST_TENANT_MIGRATION_DATABASE_URL;
function databaseName(value){return decodeURIComponent(new URL(value).pathname.slice(1));}
const organizationId='org_'+'f'.repeat(32),organizationName='Synthetic Staging Clinic';
function makeState(){
 const state={updates:[{id:'update-a',updateId:31}],conversations:{chatA:{id:'chatA',name:'Synthetic',messages:[{id:'same-message',text:'synthetic one'},{id:'same-message',text:'synthetic two'}],patient:{name:'Test Patient',phone:'000'}}},sends:{sendA:{status:'pending'}},jobs:[{id:'job-a',stage:'queued'}],manualPatients:{patientA:{id:'patientA',name:'Synthetic Patient',note:'retain'}},manualTasks:{taskA:{id:'taskA',patientId:'patientA',done:false}},audit:[{id:'audit-a',action:'synthetic'}],unknownFeature:{nested:[null,{value:'keep'}]}};
 const made=identity.bootstrap(state,{login:'Migration_Manager',name:'Synthetic Manager'},{salt:'0'.repeat(32),hash:'a'.repeat(64)});
 return {state,token:made.token};
}
async function resetDatabase(pool,state){
 await pool.query('DROP SCHEMA IF EXISTS crm_tenant CASCADE');
 await pool.query('DROP SCHEMA IF EXISTS crm_v2 CASCADE');
 await pool.query('DROP TABLE IF EXISTS clinic_state');
 await pool.query('CREATE TABLE clinic_state(id integer PRIMARY KEY CHECK(id=1),payload jsonb NOT NULL)');
 await pool.query('INSERT INTO clinic_state(id,payload) VALUES(1,$1::jsonb)',[JSON.stringify(state)]);
}

test('PostgreSQL: migration is repeatable, reconciled, rollback-safe and forward-fixable',{skip:!url},async t=>{
 const pool=new Pool({connectionString:url,max:4}),database=databaseName(url),mapping={databaseName:database,organizationId,organizationName};
 t.after(()=>pool.end());
 const fixture=makeState(),initial=fixture.state;await resetDatabase(pool,initial);
 const legacy=openTransactionStore({databaseUrl:url});t.after(()=>legacy.close());await legacy.ready;
 await initializeTenantSchema(pool,database,{sharedExistingDatabase:true});
 const before=(await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload;
 const dryRun=await migration.dryRun(pool,mapping);
 assert.equal(dryRun.status,'ready');assert.equal(dryRun.database_changed,false);assert.equal(dryRun.source.payloadSha256,migration.checksum(initial));
 assert.equal((await pool.query("SELECT to_regclass('crm_tenant.migration_control') AS table_name")).rows[0].table_name,null);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,before);

 const first=await migration.migrate(pool,mapping);assert.equal(first.status,'migrated');assert.equal(first.database_changed,true);assert.equal(first.reconciliation.ok,true);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,before);
 assert.deepEqual((await pool.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1',[organizationId])).rows[0].payload,initial);
 assert.equal((await pool.query('SELECT count(*)::int AS count FROM crm_tenant.logins')).rows[0].count,1);
 assert.equal((await pool.query('SELECT count(*)::int AS count FROM crm_tenant.sessions')).rows[0].count,1);
 assert.deepEqual((await pool.query('SELECT source_payload FROM crm_tenant.migration_control WHERE id=1')).rows[0].source_payload,initial);
 const repeated=await migration.migrate(pool,mapping);assert.equal(repeated.status,'already_migrated');assert.equal(repeated.database_changed,false);

 const tenantStore=createTenantStore(pool);
 await tenantStore.transactByToken(fixture.token,state=>{state.manualPatients.patientB={id:'patientB',name:'Tenant write retained'};});
 const current=(await pool.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1',[organizationId])).rows[0].payload;
 const noOpAfterTenantWrite=await migration.migrate(pool,mapping);assert.equal(noOpAfterTenantWrite.status,'already_migrated');assert.equal(noOpAfterTenantWrite.database_changed,false);
 assert.deepEqual((await pool.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1',[organizationId])).rows[0].payload,current);
 const rollback=await migration.rollback(pool,mapping);assert.equal(rollback.status,'rolled_back');assert.equal(rollback.database_changed,true);assert.equal(rollback.reconciliation.ok,true);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,current);
 assert.deepEqual((await pool.query('SELECT source_payload FROM crm_tenant.migration_control WHERE id=1')).rows[0].source_payload,initial);
 assert(!JSON.stringify(rollback).includes(fixture.token));
 const tampered=structuredClone(current);tampered.manualPatients.unexpected={id:'unexpected',name:'Do not silently merge'};
 await pool.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb WHERE id=$1',[organizationId,JSON.stringify(tampered)]);
 const refused=await migration.forwardFix(pool,mapping);assert.equal(refused.status,'conflict');assert.equal(refused.database_changed,false);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,current);
 await pool.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb WHERE id=$1',[organizationId,JSON.stringify(current)]);

 const legacyWrite=await legacy.transact(state=>{state.manualPatients.patientC={id:'patientC',name:'Legacy forward-fix write'};return structuredClone(state);});
 assert.equal(legacyWrite.manualPatients.patientC.name,'Legacy forward-fix write');
 const forward=await migration.forwardFix(pool,mapping);assert.equal(forward.status,'forward_fixed');assert.equal(forward.database_changed,true);assert.equal(forward.reconciliation.ok,true);
 const finalLegacy=(await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload;
 const finalTenant=(await pool.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1',[organizationId])).rows[0].payload;
 assert.deepEqual(finalTenant,finalLegacy);assert.equal(finalTenant.manualPatients.patientB.name,'Tenant write retained');assert.equal(finalTenant.manualPatients.patientC.name,'Legacy forward-fix write');
 const idempotent=await migration.migrate(pool,mapping);assert.equal(idempotent.status,'already_migrated');assert.equal(idempotent.database_changed,false);
});
