'use strict';

const crypto=require('node:crypto');

// Bounded local worker pool. The queue's claim operation owns the durable
// conversation/lease checks; this module only limits concurrent executions.
function createAiWorkerPool({claim,execute,concurrency=1,onError=()=>{},onMetric=()=>{}}={}){
 if(typeof claim!=='function'||typeof execute!=='function'||!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>8||typeof onError!=='function'||typeof onMetric!=='function')throw Error('invalid_ai_worker_pool');
 let stopped=false,scanning=null,rescan=false,sequence=0;
 const running=new Map();
 function report(){try{onError('ai_worker_pool_error');}catch(_){}}
 function metric(event,values={}){
  const item={event};
  for(const field of ['active','queueWaitMs','durationMs'])if(Number.isSafeInteger(values[field])&&values[field]>=0)item[field]=values[field];
  if(typeof values.correlationId==='string'&&/^[a-f0-9-]{36}$/i.test(values.correlationId))item.correlationId=values.correlationId;
  try{onMetric(item);}catch(_){}
 }
 function executeClaimed(task){
  const token=++sequence,startedAt=Date.now(),correlationId=crypto.randomUUID();
  metric('ai_worker_started',{active:running.size+1,queueWaitMs:task.queueWaitMs,correlationId});
  const pending=Promise.resolve().then(()=>execute(task,correlationId)).catch(report).finally(()=>{
   const durationMs=Math.max(0,Date.now()-startedAt);running.delete(token);
   metric('ai_worker_finished',{active:running.size,durationMs,correlationId});
   if(stopped)return;
   if(scanning)rescan=true;else setImmediate(()=>tick().catch(report));
  });
  running.set(token,pending);
 }
 async function tick(){
  if(stopped)return;
  if(scanning){rescan=true;return scanning;}
  scanning=(async()=>{
   while(!stopped&&running.size<concurrency){
    const task=await claim();if(stopped)return;
    if(!task)break;
    if(task.skip)continue;
    executeClaimed(task);
   }
  })().catch(report).finally(()=>{
   scanning=null;
   const shouldRescan=rescan&&!stopped&&running.size<concurrency;rescan=false;
   if(shouldRescan)setImmediate(()=>tick().catch(report));
  });
  return scanning;
 }
 async function stop(){
  stopped=true;if(scanning)await scanning.catch(report);
  await Promise.all([...running.values()]);
 }
 return {tick,stop,get activeCount(){return running.size;},get stopped(){return stopped;}};
}
module.exports={createAiWorkerPool};
