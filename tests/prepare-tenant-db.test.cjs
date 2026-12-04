'use strict';
// No database connection: Pool and migration are injected test doubles.
const {test}=require('node:test'),assert=require('node:assert/strict');const {prepareTenantDatabase}=require('../scripts/prepare-tenant-db');
const base={DATABASE_URL:'postgresql://u:p@db.example/old_db',TENANT_DATABASE_URL:'postgresql://u:secret@db.example/new_db',TENANT_DATABASE_NAME:'new_db',TENANT_PREPARE_CONFIRM:'CREATE_TENANT_SCHEMA_V1'};
function doubles(){let calls=0,closed=0,started=0;class PoolClass{constructor(config){calls++;assert.equal(config.connectionString,base.TENANT_DATABASE_URL);}on(){}async end(){closed++;}}return {PoolClass,initialize:async(_pool,name)=>{started++;assert.equal(name,'new_db');},stats:()=>({calls,closed,started})};}
test('tenant schema preparation requires confirmation and a different explicit database',async()=>{
 for(const changes of [{TENANT_PREPARE_CONFIRM:''},{TENANT_DATABASE_NAME:'old_db'},{TENANT_DATABASE_URL:'postgresql://u:p@other-host/old_db'},{DATABASE_URL:''},{TENANT_DATABASE_URL:'postgresql://broken'},{TENANT_DATABASE_URL:'postgresql://u:p@db.example/new_db?database=old_db'},{TENANT_DATABASE_URL:'postgresql://u:p@db.example/new_db?host=other'}]){
  const d=doubles();await assert.rejects(prepareTenantDatabase({...base,...changes},d));assert.equal(d.stats().calls,0);
 }
 const d=doubles();await prepareTenantDatabase(base,d);assert.deepEqual(d.stats(),{calls:1,closed:1,started:1});
});
test('tenant schema preparation closes connection on initialization failure',async()=>{
 const d=doubles();d.initialize=async()=>{throw Error('noisy credential-like error');};await assert.rejects(prepareTenantDatabase(base,d));assert.equal(d.stats().closed,1);
});
