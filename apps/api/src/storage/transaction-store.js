'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {Pool} = require('pg');
const relational = require('./relational-state');
const schemaMigrations = require('./schema-migrations');
const EMPTY = () => ({updates:[],conversations:{},sends:{},jobs:[]});
function validate(state, normalize=true) {
  if(!state || !Array.isArray(state.updates) || !state.conversations || typeof state.conversations!=='object' || !state.sends || typeof state.sends!=='object')throw Error('invalid_store');
  if(!Array.isArray(state.jobs)){if(state.jobs!==undefined)throw Error('invalid_store');if(normalize)state.jobs=[];}
  return state;
}
async function initializeLegacySchema(client){
  await client.query('SELECT pg_advisory_xact_lock(735812760)');
  await client.query('CREATE TABLE IF NOT EXISTS clinic_state (id integer PRIMARY KEY CHECK (id=1), payload jsonb NOT NULL)');
  await client.query('INSERT INTO clinic_state (id,payload) VALUES (1,$1::jsonb) ON CONFLICT (id) DO NOTHING',[JSON.stringify(EMPTY())]);
  // Lock the compatibility row before entity DDL, preserving the same order as
  // live legacy transactions and the existing deployment migration path.
  const legacy=await client.query('SELECT payload,md5(payload::text) AS hash FROM clinic_state WHERE id=1 FOR UPDATE');
  if(legacy.rowCount!==1)throw Error('invalid_store');
  await relational.initialize(client);
  const migration=await schemaMigrations.apply(client);
  await relational.load(client,validate(legacy.rows[0].payload,false),legacy.rows[0].hash);
  return {relationalMigration:migration};
}
function openTransactionStore(config,{onLockWait=()=>{},onPoolError=()=>{}}={}) {
  if(typeof onLockWait!=='function'||typeof onPoolError!=='function')throw Error('invalid_storage_observer');
  if(config.databaseUrl) {
    const pool = new Pool({connectionString:config.databaseUrl, connectionTimeoutMillis:10000, max:6});
    pool.on('error',()=>{try{onPoolError('legacy');}catch(_){}});
    const ready=(async()=>{
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        await initializeLegacySchema(client);
        await client.query('COMMIT');
      }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
    })();
    async function transact(fn) {
      await ready; const client=await pool.connect();
      try {
        await client.query('BEGIN');
        const lockStarted=process.hrtime.bigint();
        let result;
        try{result=await client.query('SELECT payload,md5(payload::text) AS hash FROM clinic_state WHERE id=1 FOR UPDATE');}
        finally{try{onLockWait('legacy',Number(process.hrtime.bigint()-lockStarted)/1e6);}catch(_){}}
        if(result.rowCount!==1)throw Error('invalid_store');
        const legacy=validate(result.rows[0].payload,false), loaded=await relational.load(client,legacy,result.rows[0].hash), state=validate(loaded.state), value=fn(state);
        if(value && typeof value.then==='function')throw Error('async_transaction_forbidden');
        await relational.save(client,loaded.maps,state);
        await client.query('COMMIT');return value;
      } catch(error) {try{await client.query('ROLLBACK');}catch(_){}throw error;} finally {client.release();}
    }
    async function inspect(fn) {
      await ready;const client=await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const result=await client.query('SELECT payload FROM clinic_state WHERE id=1');
        if(result.rowCount!==1)throw Error('invalid_store');
        const value=fn(validate(result.rows[0].payload,false));
        if(value&&typeof value.then==='function')throw Error('async_inspection_forbidden');
        await client.query('COMMIT');return value;
      }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
    }
    return {ready,transact,inspect,close:()=>pool.end(),kind:'postgres'};
  }
  if(config.requireDatabase)throw Error('database_url_required_on_render');
  let state=EMPTY();
  try {state=validate(JSON.parse(fs.readFileSync(config.file,'utf8')));}catch(e){if(e.code!=='ENOENT')throw Error('Не удалось прочитать хранилище: запуск остановлен.');}
  let lock=Promise.resolve();
  function transact(fn) {
    const work=lock.then(()=>{
      const candidate=structuredClone(state), result=fn(candidate);
      if(result && typeof result.then==='function')throw Error('async_transaction_forbidden');
      fs.mkdirSync(path.dirname(config.file),{recursive:true});const temp=config.file+'.tmp';fs.writeFileSync(temp,JSON.stringify(candidate),{mode:0o600});fs.renameSync(temp,config.file);state=candidate;return result;
    });
    lock=work.catch(()=>{});return work;
  }
  async function inspect(fn){await lock;const value=fn(structuredClone(state));if(value&&typeof value.then==='function')throw Error('async_inspection_forbidden');return value;}
  return {ready:Promise.resolve(),transact,inspect,close:async()=>{await lock;},kind:'temporary'};
}
module.exports={openTransactionStore,initializeLegacySchema};
