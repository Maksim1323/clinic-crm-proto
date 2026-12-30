'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTenantAiScheduler}=require('../src/workflow/tenant-ai-scheduler');
const {createObservability}=require('../src/observability/monitor');

const ORGS=['org_'+'a'.repeat(32),'org_'+'b'.repeat(32),'org_'+'c'.repeat(32),'org_'+'d'.repeat(32)];
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function until(predicate){for(let i=0;i<30;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('condition_not_reached');}
test('scheduler bounds worker concurrency and advances its tenant cursor across a page',async()=>{
 const queries=[],calls=[],correlations=[],executionContexts=[],gates=new Map(),metricEvents=[],logs=[];let active=0,maximum=0;
 const monitor=createObservability({env:{},writeLog:line=>logs.push(JSON.parse(line))});
 const store={async pendingOrganizations(after,limit){queries.push({after,limit});return ORGS.filter(id=>id>after).slice(0,limit);}};
 const worker={async runOnce(organizationId,correlationId){return monitor.runWithCorrelationId(correlationId,async()=>{calls.push(organizationId);correlations.push(correlationId);executionContexts.push(monitor.currentCorrelationId());monitor.log('info','tenant_worker_execution',{worker:'tenant'});active++;maximum=Math.max(maximum,active);const gate=deferred();gates.set(organizationId,gate);await gate.promise;active--;return {status:'idle'};});}};
 const scheduler=createTenantAiScheduler({store,worker,intervalMs:60_000,batchSize:4,concurrency:2,onMetric:item=>{metricEvents.push(item);monitor.runWithCorrelationId(item.correlationId,()=>monitor.log('info',item.event,{worker:'tenant',active:item.active,duration_ms:item.durationMs}));}});
 try{
  await scheduler.tick();await until(()=>calls.length===2);assert.deepEqual(calls,ORGS.slice(0,2));assert.equal(maximum,2);
  gates.get(ORGS[0]).resolve();gates.get(ORGS[1]).resolve();await until(()=>metricEvents.filter(item=>item.event==='tenant_ai_worker_finished').length===2);
  await scheduler.tick();await until(()=>calls.length===4);gates.get(ORGS[2]).resolve();gates.get(ORGS[3]).resolve();await until(()=>metricEvents.filter(item=>item.event==='tenant_ai_worker_finished').length===4);assert.deepEqual(calls,ORGS);assert.equal(queries[0].after,'');assert.equal(queries[1].after,ORGS[1]);assert(queries.every(query=>query.limit===4));
 }finally{for(const gate of gates.values())gate.resolve();await scheduler.stop();}
 assert.equal(maximum,2);assert(correlations.every(id=>/^[a-f0-9-]{36}$/i.test(id)));
 const started=metricEvents.filter(item=>item.event==='tenant_ai_worker_started'),finished=metricEvents.filter(item=>item.event==='tenant_ai_worker_finished');assert.deepEqual(started.map(item=>item.correlationId).sort(),finished.map(item=>item.correlationId).sort());assert.deepEqual(correlations.slice().sort(),started.map(item=>item.correlationId).sort());assert.deepEqual(executionContexts.slice().sort(),started.map(item=>item.correlationId).sort());assert(started.every(item=>item.active<=2));
 const rows=logs,executionLogs=rows.filter(row=>row.event==='tenant_worker_execution'),startLogs=rows.filter(row=>row.event==='tenant_ai_worker_started'),finishLogs=rows.filter(row=>row.event==='tenant_ai_worker_finished');assert.equal(startLogs.length,4);assert.equal(finishLogs.length,4);assert.equal(new Set(startLogs.map(row=>row.correlation_id)).size,4);assert.deepEqual(startLogs.map(row=>row.correlation_id).sort(),finishLogs.map(row=>row.correlation_id).sort());assert.deepEqual(executionLogs.map(row=>row.correlation_id).sort(),startLogs.map(row=>row.correlation_id).sort());assert(!logs.join('').includes('org_'));assert(metricEvents.every(item=>!Object.hasOwn(item,'organizationId')&&!Object.hasOwn(item,'jobId')&&!Object.hasOwn(item,'chatId')&&!Object.hasOwn(item,'text')));assert(rows.every(row=>!Object.hasOwn(row,'organizationId')&&!Object.hasOwn(row,'jobId')&&!Object.hasOwn(row,'chatId')&&!Object.hasOwn(row,'text')));
});
test('scheduler rejects invalid scan and concurrency limits',()=>{
 const store={pendingOrganizations:async()=>[]},worker={runOnce:async()=>({status:'idle'})};
 assert.throws(()=>createTenantAiScheduler({store,worker,batchSize:101}),/invalid_tenant_ai_scheduler/);
 assert.throws(()=>createTenantAiScheduler({store,worker,concurrency:0}),/invalid_tenant_ai_scheduler/);
 assert.throws(()=>createTenantAiScheduler({store,worker,intervalMs:100}),/invalid_tenant_ai_scheduler/);
});
test('scheduler stop prevents new scans and waits for an active tenant worker',async()=>{
 let calls=0;const gate=deferred(),store={async pendingOrganizations(){return [ORGS[0]];}},worker={async runOnce(){calls++;await gate.promise;}};
 const scheduler=createTenantAiScheduler({store,worker,intervalMs:60_000});await scheduler.tick();await until(()=>calls===1);
 let stopped=false;const stopping=scheduler.stop().then(()=>{stopped=true;});await new Promise(resolve=>setImmediate(resolve));assert.equal(stopped,false);
 gate.resolve();await stopping;assert.equal(stopped,true);await scheduler.tick();assert.equal(calls,1);
});
