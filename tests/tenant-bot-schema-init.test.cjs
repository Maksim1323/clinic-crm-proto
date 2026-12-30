'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const botCrypto=require('../src/storage/tenant-bot-crypto');
const {initializeBotSchema}=require('../src/storage/tenant-bot-registry');
const key=crypto.randomBytes(32),otherKey=crypto.randomBytes(32),sentinelOrg='org_'+'0'.repeat(32),sentinelBot='99999',sentinelToken=sentinelBot+':'+'c'.repeat(32);
function initializerPool(mode,version=mode==='upgrade'?1:2,key=botCrypto.seal(keyRef(),sentinelOrg,sentinelBot,1,sentinelToken)){
 const queries=[];let migrated=false;
 return {queries,async connect(){return {async query(sql,args=[]){queries.push([sql,args]);
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return {rowCount:0,rows:[]};
  if(sql.startsWith('SELECT pg_advisory_xact_lock'))return {rowCount:1,rows:[{}]};
  if(sql.startsWith('SELECT version FROM crm_tenant.schema_version'))return {rowCount:1,rows:[{version:1}]};
  if(sql.startsWith("SELECT to_regclass('crm_tenant.bots')"))return {rowCount:1,rows:[mode==='fresh'&&!migrated?{bots:null,version_table:null}:{bots:'crm_tenant.bots',version_table:'crm_tenant.bot_schema_version'}]};
  if(sql.startsWith('SELECT version,key_check FROM crm_tenant.bot_schema_version'))return {rowCount:1,rows:[{version,key_check:key}]};
  if(sql.startsWith("SELECT to_regclass('crm_tenant.bot_ownership')"))return {rowCount:1,rows:[{ownership:'crm_tenant.bot_ownership',routes:'crm_tenant.bot_routes',updates:'crm_tenant.bot_updates'}]};
  if(sql.startsWith('CREATE TABLE crm_tenant.bot_schema_version'))migrated=true;
  if(sql.startsWith('UPDATE crm_tenant.bot_schema_version SET version=2'))migrated=true;
  return {rowCount:1,rows:[]};},release(){}};}};
}
function keyRef(){return key;}
test('fresh explicit bot-schema preparation creates v2 tables without connecting a bot',async()=>{
 const pool=initializerPool('fresh');assert.deepEqual(await initializeBotSchema(pool,key),{version:2,created:true});
 const sql=pool.queries.map(([query])=>query);assert(sql.some(q=>q.startsWith('CREATE TABLE crm_tenant.bot_ownership')));assert(sql.some(q=>q.startsWith('CREATE TABLE crm_tenant.bot_routes')));assert(sql.some(q=>q.startsWith('CREATE TABLE crm_tenant.bot_updates')));assert(sql.some(q=>q.includes('VALUES(1,2,$1::jsonb')));assert(!sql.some(q=>/setWebhook|deleteWebhook/i.test(q)));
});
test('v1 staging registry upgrades transactionally to v2 and preserves the key binding',async()=>{
 const pool=initializerPool('upgrade',1);assert.deepEqual(await initializeBotSchema(pool,key),{version:2,created:false});
 const sql=pool.queries.map(([query])=>query);assert(sql.some(q=>q.startsWith('ALTER TABLE crm_tenant.bots ADD COLUMN status')));assert(sql.some(q=>q.startsWith('INSERT INTO crm_tenant.bot_ownership')));assert(sql.some(q=>q.includes('UPDATE crm_tenant.bot_schema_version SET version=2')));assert.equal(sql.at(-1),'COMMIT');
});
test('bot-schema migration refuses a mismatched encryption key before DDL',async()=>{
 const wrong=botCrypto.seal(otherKey,sentinelOrg,sentinelBot,1,sentinelToken),pool=initializerPool('upgrade',1,wrong);
 await assert.rejects(initializeBotSchema(pool,key),/bot_encryption_key_mismatch/);assert(!pool.queries.some(([sql])=>sql.startsWith('ALTER TABLE')));assert(pool.queries.some(([sql])=>sql==='ROLLBACK'));
});
