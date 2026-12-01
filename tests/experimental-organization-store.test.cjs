'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{Pool}=require('pg');
const {openExperimentalStore}=require('../src/storage/experimental-organization-store');
const url=process.env.TEST_ORGANIZATION_DATABASE_URL;
const other='org_0123456789abcdef0123456789abcdef';
const sample=()=>({updates:[123],conversations:{'42':{messages:[{text:'первый бот'}]}},sends:{},jobs:[],staffUsers:{u:{login:'test',password:{hash:'synthetic'}}},manualPatients:{same:{name:'one'}},unknown:{nested:[1,2]}});
test('experimental storage refuses all non-designated databases and external addresses',()=>{
 for(const url of ['postgresql://localhost/prod','postgresql://example.com/crm_org_test','postgresql://127.0.0.1/crm_org_test?host=example.com','bad'])assert.throws(()=>openExperimentalStore(url),/experimental_database_only/);
});
test('isolated PostgreSQL: two organization states survive restarts, concurrent updates and rollback',{skip:!url},async t=>{
 // Guard is evaluated before any connection; tests only drop the experimental
 // schema in the fixed, local, dedicated crm_org_test database.
 const store=openExperimentalStore(url);await store.ready;const pool=new Pool({connectionString:url});t.after(async()=>{await store.close();await pool.end();});
 await pool.query('DROP SCHEMA crm_org_experiment CASCADE');await pool.query('CREATE SCHEMA crm_org_experiment');await pool.query('CREATE TABLE crm_org_experiment.organizations (id text PRIMARY KEY,name text NOT NULL,payload jsonb NOT NULL,revision bigint NOT NULL DEFAULT 0)');
 const one=sample(),copy=structuredClone(one);await store.create('first','Первая',one);assert.deepEqual(one,copy);
 const two={updates:[123],conversations:{'42':{messages:[{text:'второй бот'}]}},sends:{},jobs:[],manualPatients:{same:{name:'two'}},counter:0};await store.create(other,'Вторая',two);
 await assert.rejects(store.create('first','Повтор',two),/duplicate key/);
 await Promise.all(Array.from({length:30},()=>store.transact(other,s=>{s.counter++;})));
 assert.equal(await store.transact(other,s=>s.counter),30);
 await assert.rejects(store.transact(other,s=>{s.counter=999;throw Error('abort')}),/abort/);
 assert.equal(await store.transact(other,s=>s.counter),30);
 await assert.rejects(store.transact(other,async s=>{s.counter=999}),/async_transaction_forbidden/);
 assert.deepEqual(await store.transact('first',s=>structuredClone(s)),copy);
 assert.equal(await store.transact(other,s=>s.conversations['42'].messages[0].text),'второй бот');
 await assert.rejects(store.transact('org_ffffffffffffffffffffffffffffffff',()=>{}),/organization_not_found/);
 const reopened=openExperimentalStore(url);await reopened.ready;try{assert.deepEqual(await reopened.transact('first',s=>structuredClone(s)),copy);assert.equal(await reopened.transact(other,s=>s.counter),30);}finally{await reopened.close();}
 // Oversized JSONB integer must not silently round and overwrite the source.
 await pool.query("UPDATE crm_org_experiment.organizations SET payload=jsonb_set(payload,'{unrepresentable}','9007199254740993'::jsonb) WHERE id='first'");
 await assert.rejects(store.transact('first',()=>{}),/roundtrip_mismatch/);
 assert.equal((await pool.query("SELECT payload->>'unrepresentable' n FROM crm_org_experiment.organizations WHERE id='first'")).rows[0].n,'9007199254740993');
});
