'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {prepareTenantBotSchema}=require('../scripts/prepare-tenant-bot-schema');
const base={DATABASE_URL:'postgresql://operator:secret@db.example/clinic_stage',TENANT_DATABASE_NAME:'clinic_stage',TENANT_BOT_PREPARE_CONFIRM:'PREPARE_TENANT_BOT_SCHEMA_V2',TENANT_BOT_ENCRYPTION_KEY:'a1b2'.repeat(16)};
test('tenant bot schema DDL requires explicit confirmation, exact database name and a valid encryption key',async()=>{
 let created=0,ended=0,initialized=0;class FakePool{constructor(options){created++;assert.equal(options.connectionString,base.DATABASE_URL);assert.equal(options.max,2);}on(){}async end(){ended++;}}
 const dependencies={PoolClass:FakePool,initialize:async(_pool,key)=>{initialized++;assert.equal(key.toString('hex'),base.TENANT_BOT_ENCRYPTION_KEY);}};
 for(const change of [{TENANT_BOT_PREPARE_CONFIRM:''},{TENANT_DATABASE_NAME:'wrong'},{DATABASE_URL:'postgresql://db.example/clinic_stage?host=attacker.example'},{TENANT_BOT_ENCRYPTION_KEY:'00'.repeat(32)}])await assert.rejects(prepareTenantBotSchema({...base,...change},dependencies));
 assert.equal(created,0);assert.equal(initialized,0);await prepareTenantBotSchema(base,dependencies);assert.equal(created,1);assert.equal(initialized,1);assert.equal(ended,1);
});
test('the explicit schema command closes its pool even when the guarded initializer rejects',async()=>{
 let ended=0;class FakePool{constructor(){}on(){}async end(){ended++;}}
 await assert.rejects(prepareTenantBotSchema(base,{PoolClass:FakePool,initialize:async()=>{throw Error('forced');}}),/forced/);assert.equal(ended,1);
});
