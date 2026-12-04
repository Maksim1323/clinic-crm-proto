'use strict';
// Query doubles only: no local server, database or Telegram calls.
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const box=require('../src/storage/tenant-bot-crypto');const identity=require('../src/workflow/identity');
const {createTenantBotRegistry}=require('../src/storage/tenant-bot-registry');
const org='org_'+'a'.repeat(32),other='org_'+'b'.repeat(32),token='123456:'+'a'.repeat(35),key=crypto.randomBytes(32);
test('bot secrets are authenticated and bound to clinic, bot, revision and key',()=>{
 const encrypted=box.seal(key,org,'123456',1,token);assert(!JSON.stringify(encrypted).includes(token));assert.equal(box.unseal(key,org,'123456',1,encrypted),token);
 for(const [k,o,b,r,e] of [[key,other,'123456',1,encrypted],[key,org,'123457',1,encrypted],[key,org,'123456',2,encrypted],[crypto.randomBytes(32),org,'123456',1,encrypted],[key,org,'123456',1,{...encrypted,tag:Buffer.alloc(16).toString('base64')}]])assert.throws(()=>box.unseal(k,o,b,r,e),/bot_credentials_unavailable/);
 assert.throws(()=>box.keyFromEnv('00'.repeat(32)),/bot_encryption_key_required/);assert.deepEqual(box.keyFromEnv(key.toString('hex')),key);
});
function fakePool(state,session){
 let record=null;const queries=[];const uid=Object.keys(state.staffUsers)[0];
 const pool={queries,getRecord:()=>record,async query(sql,args){queries.push([sql,args]);if(sql.startsWith('SELECT version,key_check'))return {rowCount:1,rows:[{version:1,key_check:box.seal(key,'org_'+'0'.repeat(32),'99999',1,'99999:'+'c'.repeat(32))}]};if(sql.startsWith('SELECT organization_id,user_id'))return args[0]===identity.hash(session)?{rowCount:1,rows:[{organization_id:org,user_id:uid}]}:{rowCount:0,rows:[]};throw Error('unexpected query');},
 async connect(){return {async query(sql,args=[]){queries.push([sql,args]);
 if(sql.startsWith('SELECT payload FROM'))return {rowCount:1,rows:[{payload:structuredClone(state)}]};
 if(sql.startsWith('SELECT payload='))return {rowCount:1,rows:[{same:true}]};
 if(sql.startsWith('SELECT 1 FROM crm_tenant.bots'))return {rowCount:record?1:0,rows:record?[{}]:[]};
 if(sql.startsWith('INSERT INTO crm_tenant.bots')){record={org:args[0],bot:args[1],box:JSON.parse(args[3]),previous:args[4]};return {rowCount:1,rows:[]};}
 if(sql.startsWith('UPDATE crm_tenant.organizations'))return {rowCount:1,rows:[{payload:JSON.parse(args[1])}]};
 if(sql.startsWith('SELECT previous_webhook_present'))return record?{rowCount:1,rows:[{previous_webhook_present:record.previous}]}:{rowCount:0,rows:[]};
 return {rowCount:0,rows:[]};},release(){}};}};return pool;
}
function example(role='manager'){const state={updates:[],conversations:{},sends:{},jobs:[]},made=identity.bootstrap(state,{login:'manager',name:'Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)});state.staffUsers[made.user.id].role=role;return {state,session:made.token};}
test('a manager stages an encrypted bot after read-only Telegram inspection without changing webhook',async()=>{
 const {state,session}=example(),pool=fakePool(state,session),network=[];
 const external=async(url)=>{network.push(url.split('/').at(-1));return url.endsWith('/getMe')?{ok:true,result:{id:123456,is_bot:true}}:{ok:true,result:{url:'https://previous.invalid/private'}};};
 const registry=createTenantBotRegistry({pool,key,external});assert.deepEqual(await registry.stageForToken(session,token),{staged:true,previousWebhookPresent:true});
 assert.deepEqual(network,['getMe','getWebhookInfo']);assert(!JSON.stringify(pool.queries).includes(token));assert.equal(box.unseal(key,org,'123456',1,pool.getRecord().box),token);assert.deepEqual(await registry.statusForToken(session),{staged:true,previousWebhookPresent:true});
 await assert.rejects(registry.stageForToken(session,token),/bot_replacement_requires_cutover/);assert.equal(network.length,2);
});
test('staff and revoked sessions cannot stage a bot; revocation during network is rechecked',async()=>{
 const a=example('administrator'),p=fakePool(a.state,a.session);let calls=0;const r=createTenantBotRegistry({pool:p,key,external:async()=>{calls++;}});await assert.rejects(r.stageForToken(a.session,token),/forbidden/);assert.equal(calls,0);
 const badKey=createTenantBotRegistry({pool:p,key:crypto.randomBytes(32),external:async()=>{calls++;}});await assert.rejects(badKey.stageForToken(a.session,token),/bot_encryption_key_mismatch/);assert.equal(calls,0);
 const b=example(),p2=fakePool(b.state,b.session),external=async url=>{if(url.endsWith('/getMe'))return {ok:true,result:{id:123456,is_bot:true}};b.state.staffSessions[identity.hash(b.session)].expiresAt=0;return {ok:true,result:{url:''}};};
 await assert.rejects(createTenantBotRegistry({pool:p2,key,external}).stageForToken(b.session,token),/unauthorized/);assert.equal(p2.getRecord(),null);
});
