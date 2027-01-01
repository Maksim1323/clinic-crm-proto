'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {configuration}=require('../apps/api/src/storage/database-operations');
const {CONFIRMATIONS,safeSummary,run}=require('../scripts/database-operator');

function assertCode(action,code){assert.throws(action,error=>error?.message===code);}

test('operator binds the exact database name and requires TLS for remote PostgreSQL',()=>{
 assertCode(()=>configuration({DATABASE_URL:'postgresql://operator:private-secret@db.example/clinic',TENANT_DATABASE_NAME:'other'}),'database_name_mismatch');
 assertCode(()=>configuration({DATABASE_URL:'postgresql://operator:private-secret@db.example/clinic',TENANT_DATABASE_NAME:'clinic'}),'database_ssl_required');
 assert.equal(configuration({DATABASE_URL:'postgresql://operator:private-secret@db.example/clinic?sslmode=require',TENANT_DATABASE_NAME:'clinic'}).databaseName,'clinic');
 assert.equal(configuration({DATABASE_URL:'postgresql://operator@127.0.0.1/clinic',TENANT_DATABASE_NAME:'clinic'}).databaseName,'clinic');
});

test('mutating operator commands require distinct explicit confirmations before opening a pool',async()=>{
 const env={DATABASE_URL:'postgresql://operator:private-secret@db.example/clinic?sslmode=require',TENANT_DATABASE_NAME:'clinic'};
 for(const operation of ['bootstrap','migrate'])await assert.rejects(run(operation,env),/confirmation_required/);
 assert.equal(CONFIRMATIONS.bootstrap,'CREATE_MEDFLOW_TENANT_DATABASE_V1');
 assert.equal(CONFIRMATIONS.migrate,'APPLY_MEDFLOW_DATABASE_MIGRATIONS_V1');
});

test('check is reported read-only and operator summaries omit credentials and database identity',async()=>{
 class FakePool extends EventEmitter{constructor(options){super();this.options=options;this.ended=false;}async end(){this.ended=true;}}
 let captured='';
 const result=await run('check',{DATABASE_URL:'postgresql://operator:private-secret@db.example/clinic?sslmode=require',TENANT_DATABASE_NAME:'clinic'}, {
  PoolClass:FakePool,
  checkDatabase:async()=>({database:'clinic',postgresVersion:'18.7',core:{tables:13,columns:52,deepMirrorVerified:true},relationalMigrations:{version:1},tenant:{schemaVersion:1,appliedMigrations:1,validatedConstraints:9,validatedIndexes:7,validatedForeignKeys:2}}),
  writeOutput:value=>{captured+=value;}
 });
 assert.equal(result.status,'ready');assert.equal(result.database_changed,false);assert.equal(result.postgres_version,'18.7');
 assert.equal(result.verified.deep_legacy_mirror_check,true);
 assert(!Object.hasOwn(result,'database'));assert(!Object.hasOwn(result,'databaseUrl'));
 assert(!captured.includes('private-secret'));assert(!captured.includes('operator@db.example'));
 assert.equal(JSON.parse(captured).database_changed,false);
});

test('operator summaries only expose allow-listed diagnostic fields',()=>{
 const result=safeSummary('preview',{status:'blocked',database_changed:false,reason:'schema_unavailable',databaseUrl:'postgresql://private-secret',payload:{patient:'synthetic'}});
 assert.deepEqual(result,{operation:'preview',status:'blocked',database_changed:false,postgres_version:null,reason:'schema_unavailable'});
 assert(!JSON.stringify(result).includes('private-secret'));
});
