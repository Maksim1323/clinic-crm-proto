'use strict';
// Synthetic verifier double only: catalog-level PostgreSQL checks are covered
// by database-bootstrap-postgres.test.cjs on a real PostgreSQL 18.7 server.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {openTenantConnection}=require('../apps/api/src/storage/tenant-connection');
function mockPool(){
 const calls=[];let ended=0;
 const client={async query(sql){calls.push(sql);return {rowCount:1,rows:[{}]};},release(){calls.push('RELEASE');}};
 return {calls,get ended(){return ended;},on(){},async end(){ended++;},async query(sql){calls.push(sql);return {rowCount:1,rows:[{}]};},async connect(){return client;}};
}
function verifier(changes={}){return async(client,database,options)=>{
 assert.equal(database,'new_db');assert.equal(options.sharedExistingDatabase,changes.shared===true);
 assert(callsOf(client).includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));
 if(changes.error)throw Error(changes.error);
 return {database,postgresVersion:'18.7',core:{tables:13},relationalMigrations:{version:1},tenant:{schemaVersion:1}};
};}
function callsOf(client){return client.__calls||[];}
function open(pool,changes={}){
 const verifyReady=async(client,database,options)=>{
  client.__calls=pool.calls;
  return verifier({...changes,shared:options.sharedExistingDatabase})(client,database,options);
 };
 return openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:changes.shared?'new_db':'old_db',sharedExistingDatabase:changes.shared===true,PoolClass:class {constructor(){return pool;}},verifyReady});
}

test('tenant connection awaits read-only database verification and forbids unscoped access',async()=>{
 const pool=mockPool(),runtime=open(pool);await runtime.ready;await runtime.check();
 await assert.rejects(runtime.transact(()=>null),/unscoped_tenant_transaction_forbidden/);
 assert(pool.calls.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));assert(pool.calls.includes('COMMIT'));assert(pool.calls.includes('SELECT 1'));
 assert(!pool.calls.some(sql=>/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/.test(sql)));
 await runtime.close();assert.equal(pool.ended,1);
});
test('tenant connection fails closed when a read-only preflight finds invalid schema or database identity',async()=>{
 for(const code of ['tenant_database_mismatch','unsupported_tenant_schema','unsupported_relational_schema_migration','postgres_version_unsupported']){
  const pool=mockPool(),runtime=open(pool,{error:code});await assert.rejects(runtime.ready,new RegExp(code));assert(pool.calls.includes('ROLLBACK'));assert.equal(pool.ended,1);
 }
 assert.throws(()=>openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'same',legacyDatabaseName:'same'}),/tenant_database_configuration_required/);
});
test('shared database connection explicitly passes shared-existing-database readiness mode',async()=>{
 const pool=mockPool(),runtime=open(pool,{shared:true});await runtime.ready;await runtime.close();assert(pool.calls.includes('COMMIT'));
 assert.throws(()=>openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:'old_db',sharedExistingDatabase:true}),/tenant_database_configuration_required/);
});
