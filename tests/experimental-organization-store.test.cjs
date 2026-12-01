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

test('isolated PostgreSQL: transactional legacy cutover fences old writers and preserves complete state',{skip:!url},async t=>{
 const relational=require('../src/storage/relational-state');
 const {openTransactionStore}=require('../src/storage/transaction-store');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();
 const pool=new Pool({connectionString:url,max:5});t.after(()=>pool.end());
 // This dedicated local test database is disposable; never use on Render.
 await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.query('DROP SCHEMA IF EXISTS crm_v2 CASCADE');await pool.query('DROP TABLE IF EXISTS clinic_state');
 const legacy=openTransactionStore({databaseUrl:url});await legacy.ready;t.after(()=>legacy.close());
 const seed=sample();seed.staffSessions={sessionhash:{userId:'u',expiresAt:1234567890000}};seed.staffPasswordVault={entries:{u:{ciphertext:'synthetic'}}};seed.audit=[{action:'synthetic'}];seed.jobs=[{id:'old-job',stage:'queued'}];seed.futureField={dontDelete:true};
 await legacy.transact(s=>Object.assign(s,structuredClone(seed)));
 const org=openExperimentalStore(url);await org.ready;t.after(()=>org.close());
 // Inconsistent mirrors must not be migrated or overwrite the original.
 const prior=(await pool.query("SELECT payload FROM crm_v2.users WHERE record_key='u'")).rows[0].payload;
 await pool.query("UPDATE crm_v2.users SET payload=jsonb_set(payload,'{login}',to_jsonb('tampered'::text)) WHERE record_key='u'");
 await assert.rejects(org.migrateLegacy(),/inconsistent_source/);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,seed);
 await pool.query("UPDATE crm_v2.users SET payload=$1::jsonb WHERE record_key='u'",[JSON.stringify(prior)]);
 // A failed copy must roll back the fence and target along with the transaction.
 await pool.query("CREATE FUNCTION crm_org_experiment.reject_copy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test_copy_failure'; END $$");
 await pool.query('CREATE TRIGGER reject_copy BEFORE INSERT ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.reject_copy()');
 await assert.rejects(org.migrateLegacy(),/test_copy_failure/);
 assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.organizations')).rows[0].n,'0');
 assert.equal((await pool.query("SELECT count(*) n FROM pg_trigger WHERE tgname='crm_org_experiment_legacy_fence' AND NOT tgisinternal")).rows[0].n,'0');
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,seed);
 await pool.query('DROP TRIGGER reject_copy ON crm_org_experiment.organizations');
 // Simulate an old instance already holding the compatibility lock: cutover
 // must wait, then copy its final committed write, not an earlier snapshot.
 const c=await pool.connect();await c.query('BEGIN');const locked=await c.query('SELECT payload,md5(payload::text) hash FROM clinic_state WHERE id=1 FOR UPDATE');
 const loaded=await relational.load(c,locked.rows[0].payload,locked.rows[0].hash);loaded.state.futureField.lastLegacyWrite='committed';await relational.save(c,loaded.maps,loaded.state);
 const migrating=org.migrateLegacy();let settled=false;migrating.finally(()=>{settled=true;}).catch(()=>{});
 await new Promise(r=>setTimeout(r,80));assert.equal(settled,false);await c.query('COMMIT');c.release();
 assert.deepEqual(await migrating,{status:'migrated'});const expected={...seed,futureField:{dontDelete:true,lastLegacyWrite:'committed'}};
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 assert.deepEqual(await org.transact('first',s=>structuredClone(s)),expected);
 await assert.rejects(legacy.transact(s=>{s.futureField.shouldNotWrite=true}),/legacy_write_blocked/);
 await assert.rejects(pool.query('TRUNCATE clinic_state'),/legacy_write_blocked/);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 // Repeated migration must not overwrite changes made in the new target.
 await org.transact('first',s=>{s.futureField.newWrite=true;});await org.create(other,'Вторая',{updates:[],conversations:{},sends:{},jobs:[]});
 assert.deepEqual(await org.migrateLegacy(),{status:'already_migrated'});
 assert.equal(await org.transact('first',s=>s.futureField.newWrite),true);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 await pool.query('DROP TRIGGER crm_org_experiment_legacy_fence ON clinic_state');
 await assert.rejects(org.migrateLegacy(),/migration_incomplete/);
});
