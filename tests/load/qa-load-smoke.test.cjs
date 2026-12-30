'use strict';

// Local, in-process smoke load only. This deliberately has no remote target,
// no PostgreSQL connection, no real provider account, and synthetic messages.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {createServer}=require('../test-server.cjs');

const REQUESTS=40;
const WORKER_LIMIT=4;
const WEBHOOK_SECRET='synthetic_load_webhook_secret_123456';
function sleep(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
function percentile(values,q){if(!values.length)return null;const sorted=values.slice().sort((a,b)=>a-b);return Number(sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*q)-1)].toFixed(2));}
function aiResponse(){return {ok:true,status:200,json:async()=>({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({action:'reply',reply:'Synthetic load response',reason:'',summary:''})}]}}]})};}
function response(data){return {ok:true,status:200,json:async()=>data};}
async function until(predicate,timeoutMs=20_000){const end=Date.now()+timeoutMs;while(Date.now()<end){if(predicate())return;await sleep(10);}assert.fail('synthetic_load_worker_drain_timeout');}

test('QA-01 local synthetic API and queue load smoke',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'clinic-crm-qa-load-'));
 const dataFile=path.join(directory,'state.json'),logLines=[];let activeAi=0,maxActiveAi=0,generated=0,sent=0;
 const providerFetch=async(url)=>{
  if(String(url).includes('generateContent')){activeAi++;maxActiveAi=Math.max(maxActiveAi,activeAi);generated++;await sleep(10);activeAi--;return aiResponse();}
  if(String(url).includes('sendMessage')){sent++;return response({ok:true,result:{message_id:sent+1000}});}
  throw Error('unexpected_local_load_request');
 };
 const env={
  ADMIN_TOKEN:'synthetic-load-admin-token-long-enough-123456',
  TELEGRAM_BOT_TOKEN:'123456:'+'s'.repeat(35),
  TELEGRAM_WEBHOOK_SECRET:WEBHOOK_SECRET,
  GEMINI_API_KEY:'synthetic-load-provider-key',
  AI_WORKER_POOL_ENABLED:'true',
  AI_WORKER_CONCURRENCY:String(WORKER_LIMIT)
 };
 const server=createServer({env,fetch:providerFetch,dataFile,observabilityLogger:line=>logLines.push(line)});
 t.after(async()=>{
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  else await new Promise(resolve=>setImmediate(resolve));
  fs.rmSync(directory,{recursive:true,force:true});
 });
 await server.ready;
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const base=`http://127.0.0.1:${server.address().port}`;
 const latencies=[];let cursor=0;
 const clientCount=8;
 const clients=Array.from({length:clientCount},async()=>{
  while(true){const index=cursor++;if(index>=REQUESTS)return;
   const started=performance.now();
   const result=await fetch(base+'/api/telegram/webhook',{
    method:'POST',
    headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':WEBHOOK_SECRET},
    body:JSON.stringify({update_id:50_000+index,message:{message_id:50_000+index,chat:{id:80_000+index,type:'private'},from:{first_name:'Synthetic'},text:`Synthetic load request ${index}`}})
   });
   latencies.push(performance.now()-started);assert.equal(result.status,200,`synthetic request ${index} should be accepted`);
  }
 });
 const startedAt=performance.now();await Promise.all(clients);
 await until(()=>logLines.map(line=>JSON.parse(line)).filter(row=>row.event==='ai_worker_finished'&&row.worker==='legacy').length===REQUESTS);
 const elapsedMs=performance.now()-startedAt,rows=logLines.map(line=>JSON.parse(line));
 const apiRows=rows.filter(row=>row.event==='http_request_complete'&&row.route==='webhook');
 const workerStarts=rows.filter(row=>row.event==='ai_worker_started'&&row.worker==='legacy');
 const workerFinishes=rows.filter(row=>row.event==='ai_worker_finished'&&row.worker==='legacy');
 const queueRows=rows.filter(row=>row.event==='ai_queue_job_claimed'&&row.worker==='legacy');
 const dbLockRows=rows.filter(row=>row.event==='db_lock_wait');
 assert.equal(apiRows.length,REQUESTS);assert.equal(workerStarts.length,REQUESTS);assert.equal(workerFinishes.length,REQUESTS);
 assert.equal(queueRows.length,REQUESTS);assert.equal(generated,REQUESTS);assert.equal(sent,REQUESTS);
 assert(maxActiveAi>1,'synthetic provider delay should exercise concurrent worker slots');
 assert(maxActiveAi<=WORKER_LIMIT,`AI concurrency exceeded configured limit ${WORKER_LIMIT}`);
 assert(workerStarts.every(row=>row.active<=WORKER_LIMIT));
 const report={
  kind:'local_synthetic_smoke_not_staging_capacity',
  storage:'temporary JSON file; PostgreSQL was not measured',
  requests:REQUESTS,
  accepted:apiRows.filter(row=>row.status===200).length,
  completedWorkers:workerFinishes.length,
  generated,
  sent,
  elapsedMs:Number(elapsedMs.toFixed(2)),
  apiLatencyMs:{p50:percentile(latencies,.50),p95:percentile(latencies,.95),p99:percentile(latencies,.99)},
  queueAgeMs:{p50:percentile(queueRows.map(row=>row.queue_age_ms),.50),p95:percentile(queueRows.map(row=>row.queue_age_ms),.95)},
  maxConcurrentAiRequests:maxActiveAi,
  configuredWorkerLimit:WORKER_LIMIT,
  postgresLockSamples:dbLockRows.length
 };
 process.stdout.write('# QA_LOAD_REPORT '+JSON.stringify(report)+'\n');
});
