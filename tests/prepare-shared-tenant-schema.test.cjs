'use strict';
// The database connector and initializer are test doubles; no DDL is run.
const {test}=require('node:test'),assert=require('node:assert/strict');const {prepareSharedTenantSchema}=require('../scripts/prepare-shared-tenant-schema');
const base={DATABASE_URL:'postgresql://u:secret@db.example/current_db',TENANT_DATABASE_NAME:'current_db',TENANT_PREPARE_CONFIRM:'PREPARE_SHARED_TENANT_SCHEMA_V1'};
test('shared schema preparation requires explicit name and confirmation',async()=>{
 let created=0,ended=0,initialized=0;class FakePool{constructor(opts){created++;assert.equal(opts.connectionString,base.DATABASE_URL);}on(){}async end(){ended++;}}
 const deps={PoolClass:FakePool,initialize:async(_pool,name,opts)=>{initialized++;assert.equal(name,'current_db');assert.deepEqual(opts,{sharedExistingDatabase:true});}};
 for(const change of [{TENANT_PREPARE_CONFIRM:''},{TENANT_DATABASE_NAME:'wrong'},{DATABASE_URL:'postgresql://db/current_db?host=bad'},{DATABASE_URL:''}])await assert.rejects(prepareSharedTenantSchema({...base,...change},deps));
 assert.equal(created,0);await prepareSharedTenantSchema(base,deps);assert.equal(created,1);assert.equal(initialized,1);assert.equal(ended,1);
});
