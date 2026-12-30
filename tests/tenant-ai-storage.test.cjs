'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTenantStore}=require('../src/storage/tenant-store');

const ORG='org_'+'a'.repeat(32),BOT_ID='123456';
function poolDouble({botStatus='active',botId=BOT_ID,revision=4}={}){
 let payload={updates:[],conversations:{},sends:{},jobs:[]};const calls=[];
 return {calls,get payload(){return structuredClone(payload);},async query(sql,args=[]){calls.push({sql,args});
  if(sql.startsWith('SELECT o.id FROM crm_tenant.organizations'))return ORG>args[0]?{rowCount:1,rows:[{id:ORG}]}:{rowCount:0,rows:[]};
  throw Error('unexpected_pool_query: '+sql);
 },async connect(){return {async query(sql,args=[]){calls.push({sql,args});
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return {rowCount:0,rows:[]};
  if(sql.startsWith('SELECT name,payload FROM crm_tenant.organizations'))return {rowCount:1,rows:[{name:'Clinic A',payload:structuredClone(payload)}]};
  if(sql.startsWith('SELECT bot_id,revision,status FROM crm_tenant.bots'))return {rowCount:1,rows:[{bot_id:botId,revision,status:botStatus}]};
  if(sql.startsWith('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations'))return {rowCount:1,rows:[{same:true}]};
  if(sql.startsWith('UPDATE crm_tenant.organizations SET payload=$2::jsonb')){payload=JSON.parse(args[1]);return {rowCount:1,rows:[{payload:structuredClone(payload)}]};}
  throw Error('unexpected_transaction_query: '+sql);
 },release(){}};}};
}
test('worker transactions require an active bot revision bound to the same tenant row',async()=>{
 const pool=poolDouble(),store=createTenantStore(pool),lockWaits=[];store.setMonitoring({onLockWait:(storage,durationMs)=>lockWaits.push({storage,durationMs})});const result=await store.transactForWorker(ORG,(state,name,scope)=>{
  assert.equal(name,'Clinic A');assert.deepEqual(scope,{organizationId:ORG,organizationName:'Clinic A',bot:{botId:BOT_ID,revision:4}});state.marker='worker-write';return 'done';
 },{botId:BOT_ID,revision:4});
 assert.equal(result,'done');assert.equal(pool.payload.marker,'worker-write');assert(pool.calls.some(call=>call.sql.includes('FOR SHARE')&&call.args[0]===ORG));
 assert.equal(lockWaits.length,2);assert(lockWaits.every(item=>item.storage==='tenant'&&item.durationMs>=0));
 const inactive=createTenantStore(poolDouble({botStatus:'unknown'}));await assert.rejects(inactive.transactForWorker(ORG,()=>null,{botId:BOT_ID,revision:4}),/tenant_ai_bot_changed/);
 await assert.rejects(store.transactForWorker(ORG,()=>null,{botId:'bad',revision:4}),/invalid_tenant_worker_scope/);
});
test('pending organization scan is bounded, cursor-based, active-bot-only, and tenant-tagged',async()=>{
 const pool=poolDouble(),store=createTenantStore(pool);
 assert.deepEqual(await store.pendingOrganizations('',25),[ORG]);
 const query=pool.calls[0];assert.deepEqual(query.args,['',25]);assert.match(query.sql,/b\.status='active'/);assert.match(query.sql,/jobs\.job->>'tenantId'=o\.id/);assert.match(query.sql,/jobs\.job->>'stage' IN \('queued','generating','sending'\)/);assert.match(query.sql,/ORDER BY o\.id LIMIT \$2/);
 assert.deepEqual(await store.pendingOrganizations(ORG,1),[]);assert.deepEqual(pool.calls.at(-1).args,[ORG,1]);
 await assert.rejects(store.pendingOrganizations('foreign-org',1),/invalid_tenant_job_scan/);await assert.rejects(store.pendingOrganizations('',101),/invalid_tenant_job_scan/);
});
