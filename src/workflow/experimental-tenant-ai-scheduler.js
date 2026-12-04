'use strict';
// LOCAL TEST ONLY. Not registered by src/server.js. The worker itself must be
// the simulated worker; this scheduler neither selects clients nor sends data.
function openExperimentalTenantAiScheduler({store,worker,intervalMs=1000,batchSize=20,concurrency=2,onError=()=>{}}){
 if(!store||typeof store.pendingOrganizations!=='function'||!worker||typeof worker.runOnce!=='function'||!Number.isSafeInteger(intervalMs)||intervalMs<25||intervalMs>60000||!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>100||!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>20||typeof onError!=='function')throw Error('invalid_test_scheduler');
 let closed=false,timer=null,scan=null,cursor='';const running=new Map();
 function report(){try{onError('experimental_scheduler_error');}catch(_){}}
 async function tick(){
  if(closed)return;if(scan)return scan;
  scan=(async()=>{
   if(running.size>=concurrency)return;
   const ids=await store.pendingOrganizations(cursor,batchSize);if(closed)return;
   let visited=0;
   for(const id of ids){
    if(closed||running.size>=concurrency)break;
    visited++;cursor=id;if(running.has(id))continue;
    // Reserve the slot before invoking the worker, even if it resolves quickly.
    const p=Promise.resolve().then(()=>worker.runOnce(id)).catch(report).finally(()=>running.delete(id));running.set(id,p);
   }
   if(visited===ids.length&&ids.length<batchSize)cursor='';
  })().finally(()=>{scan=null;});return scan;
 }
 function start(){
  if(closed)throw Error('scheduler_stopped');if(timer)return;
  timer=setInterval(()=>{tick().catch(report);},intervalMs);timer.unref();tick().catch(report);
 }
 async function stop(){
  closed=true;if(timer)clearInterval(timer);timer=null;
  if(scan)await scan.catch(report);await Promise.all([...running.values()]);
 }
 return {tick,start,stop};
}
module.exports={openExperimentalTenantAiScheduler};
