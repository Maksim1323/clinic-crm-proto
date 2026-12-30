'use strict';
// Production tenant queue scheduler. Organization IDs come only from the
// tenant store's bounded JSONB scan; each claim is serialized by its org row.
function createTenantAiScheduler({store,worker,intervalMs=2_000,batchSize=50,concurrency=4,onError=()=>{}}={}){
 if(!store||typeof store.pendingOrganizations!=='function'||!worker||typeof worker.runOnce!=='function'||!Number.isSafeInteger(intervalMs)||intervalMs<250||intervalMs>60_000||!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>100||!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>20||typeof onError!=='function')throw Error('invalid_tenant_ai_scheduler');
 let closed=false,timer=null,scan=null,cursor='';const running=new Map();
 function report(){try{onError('tenant_ai_scheduler_error');}catch(_){}}
 async function tick(){
  if(closed)return;if(scan)return scan;
  scan=(async()=>{
   if(running.size>=concurrency)return;
   const ids=await store.pendingOrganizations(cursor,batchSize);if(closed)return;
   if(!ids.length){cursor='';return;}
   let visited=0;
   for(const organizationId of ids){
    if(closed||running.size>=concurrency)break;
    visited++;cursor=organizationId;if(running.has(organizationId))continue;
    const pending=Promise.resolve().then(()=>worker.runOnce(organizationId)).catch(report).finally(()=>running.delete(organizationId));
    running.set(organizationId,pending);
   }
   if(visited===ids.length&&ids.length<batchSize)cursor='';
  })().catch(error=>{cursor='';report();}).finally(()=>{scan=null;});
  return scan;
 }
 function start(){
  if(closed)throw Error('tenant_ai_scheduler_stopped');if(timer)return;
  timer=setInterval(()=>{tick().catch(report);},intervalMs);timer.unref();tick().catch(report);
 }
 async function stop(){closed=true;if(timer)clearInterval(timer);timer=null;if(scan)await scan.catch(report);await Promise.all([...running.values()]);}
 return {tick,start,stop};
}
module.exports={createTenantAiScheduler};
