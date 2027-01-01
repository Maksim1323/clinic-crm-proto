'use strict';
// Read-only rehearsal of a candidate container. Never prints payloads or secrets.
// It neither migrates the database nor enables organizations in the application.
const {Pool}=require('pg');
const {isDeepStrictEqual}=require('node:util');
const relational=require('../apps/api/src/storage/relational-state');
const {preview,counts}=require('../apps/api/src/storage/tenant-migration-preview');
async function main(){
 if(!process.env.DATABASE_URL){console.error('DATABASE_URL не задан.');process.exitCode=1;return;}
 const pool=new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:10000,max:1});
 try{
  const client=await pool.connect();try{
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const old=await client.query('SELECT payload,md5(payload::text) AS hash FROM clinic_state WHERE id=1');
   const meta=await client.query('SELECT version,legacy_hash FROM crm_v2.migration_meta WHERE id=1');
   if(old.rowCount!==1||meta.rowCount!==1||meta.rows[0].version!==1||old.rows[0].hash!==meta.rows[0].legacy_hash)throw Error('inconsistent_source');
   const state=relational.join(await relational.readMaps(client));
   if(!isDeepStrictEqual(state,old.rows[0].payload))throw Error('inconsistent_source');
   // PostgreSQL comparison detects precision loss during conversion to JS.
   const same=await client.query('SELECT payload=$1::jsonb AS same FROM clinic_state WHERE id=1',[JSON.stringify(state)]);
   if(!same.rows[0]?.same)throw Error('inexact_source');
   const candidate=preview(state),restored=candidate.organizations.first.state;
   const roundtrip=await client.query('SELECT payload=$1::jsonb AS same FROM clinic_state WHERE id=1',[JSON.stringify(restored)]);
   if(!roundtrip.rows[0]?.same||!isDeepStrictEqual(state,restored))throw Error('preview_mismatch');
   await client.query('COMMIT');console.log(JSON.stringify({status:'ok',operation:'read-only-preview',counts:counts(restored),database_changed:false,organizations_enabled:false},null,2));
  }finally{client.release();}
 }catch(_){console.error('Проверка не выполнена: источник недоступен или его состояние не прошло проверку целостности. Данные не изменены.');process.exitCode=1;}finally{await pool.end();}
}
main();
