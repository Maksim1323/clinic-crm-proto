'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createAiWorkerPool}=require('../src/workflow/ai-worker-pool');
const {readConfig}=require('../src/config');
const {createServer}=require('./test-server.cjs');

function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function until(predicate,timeout=5000){const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('condition_not_reached');}
function aiResponse(reply){return {ok:true,status:200,json:async()=>({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({action:'reply',reply,reason:'',summary:''})}]}}]})};}
function response(data,status=200){return {ok:status>=200&&status<300,status,json:async()=>data};}

async function startFixture({fetch,concurrency=2,enabled=true,initialState=null}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-ai-pool-')),file=path.join(dir,'state.json');
 if(initialState)fs.writeFileSync(file,JSON.stringify(initialState));
 const secret='synthetic_webhook_secret_1234567890';
 const env={ADMIN_TOKEN:'synthetic-admin-token-with-more-than-24-characters',TELEGRAM_BOT_TOKEN:'123456:'+'s'.repeat(35),TELEGRAM_WEBHOOK_SECRET:secret,GEMINI_API_KEY:'synthetic-gemini-key',AI_WORKER_POOL_ENABLED:enabled?'true':'false',AI_WORKER_CONCURRENCY:String(concurrency)};
 const logLines=[],server=createServer({env,fetch,dataFile:file,observabilityLogger:line=>logLines.push(line)});await server.ready;
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const root='http://127.0.0.1:'+server.address().port;
 async function incoming(updateId,chatId,text){
  const result=await fetchHttp(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify({update_id:updateId,message:{message_id:updateId,chat:{id:chatId,type:'private'},from:{first_name:'Synthetic'},text}})});
  assert.equal(result.status,200);
 }
 async function close(){
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  await new Promise(resolve=>setImmediate(resolve));fs.rmSync(dir,{recursive:true,force:true});
 }
 return {server,file,incoming,logLines,close};
}
const fetchHttp=global.fetch;

test('AI worker pool defaults to serial work and accepts only bounded opt-in concurrency',()=>{
 const defaults=readConfig({});assert.equal(defaults.aiWorkerPoolEnabled,false);assert.equal(defaults.aiWorkerConcurrency,2);
 const enabled=readConfig({AI_WORKER_POOL_ENABLED:'TRUE',AI_WORKER_CONCURRENCY:'4'});assert.equal(enabled.aiWorkerPoolEnabled,true);assert.equal(enabled.aiWorkerConcurrency,4);
 assert.equal(readConfig({AI_WORKER_POOL_ENABLED:'yes',AI_WORKER_CONCURRENCY:'99'}).aiWorkerPoolEnabled,false);assert.equal(readConfig({AI_WORKER_CONCURRENCY:'0'}).aiWorkerConcurrency,2);
});

test('AI worker pool bounds global concurrency, refills slots, and emits identifier-free timing metrics',async()=>{
 const tasks=[{jobId:'synthetic-a',queueWaitMs:10},{jobId:'synthetic-b',queueWaitMs:20},{jobId:'synthetic-c',queueWaitMs:30}],started=[],gates=new Map(),metrics=[];let next=0,active=0,maximum=0;
 const pool=createAiWorkerPool({claim:async()=>tasks[next++]||null,concurrency:2,execute:async task=>{started.push(task.jobId);active++;maximum=Math.max(maximum,active);const gate=deferred();gates.set(task.jobId,gate);await gate.promise;active--;},onMetric:value=>metrics.push(value)});
 try{
  await pool.tick();await until(()=>started.length===2);assert.equal(maximum,2);assert.equal(pool.activeCount,2);
  gates.get('synthetic-a').resolve();await until(()=>started.length===3);assert.equal(maximum,2);
  gates.get('synthetic-b').resolve();gates.get('synthetic-c').resolve();await pool.stop();
 }finally{for(const gate of gates.values())gate.resolve();await pool.stop();}
 assert.equal(pool.activeCount,0);assert(metrics.some(item=>item.event==='ai_worker_started'&&item.queueWaitMs===10));
 const starts=metrics.filter(item=>item.event==='ai_worker_started'),finishes=metrics.filter(item=>item.event==='ai_worker_finished');assert(starts.every(item=>/^[a-f0-9-]{36}$/i.test(item.correlationId)));assert.deepEqual(starts.map(item=>item.correlationId).sort(),finishes.map(item=>item.correlationId).sort());
 assert(metrics.every(item=>!Object.hasOwn(item,'jobId')&&!Object.hasOwn(item,'chatId')&&!Object.hasOwn(item,'text')));
 assert.throws(()=>createAiWorkerPool({claim:async()=>null,execute:async()=>{},concurrency:0}),/invalid_ai_worker_pool/);
});

test('independent conversations are generated in parallel when the pool flag is enabled',async t=>{
 const gate=deferred(),bothStarted=deferred(),generated=[],sent=[];let active=0,maximum=0;
 const providerFetch=async(url,options={})=>{
  if(String(url).includes('generateContent')){
   const prompt=JSON.parse(options.body).contents[0].parts[0].text;generated.push(prompt);active++;maximum=Math.max(maximum,active);if(generated.length===2)bothStarted.resolve();await gate.promise;active--;
   return aiResponse(prompt.includes('question A')?'Synthetic answer A':'Synthetic answer B');
  }
  if(String(url).includes('sendMessage')){sent.push(JSON.parse(options.body));return response({ok:true,result:{message_id:sent.length+700}});}
  throw Error('unexpected_synthetic_request');
 };
 const fixture=await startFixture({fetch:providerFetch,concurrency:2});t.after(fixture.close);
 try{
  await fixture.incoming(1001,4101,'Synthetic question A');await fixture.incoming(1002,4102,'Synthetic question B');
  await Promise.race([bothStarted.promise,until(()=>generated.length===2)]);assert.equal(generated.length,2);assert.equal(maximum,2);
  gate.resolve();await until(()=>sent.length===2);await until(()=>fixture.logLines.map(line=>JSON.parse(line)).filter(row=>row.event==='ai_worker_finished').length===2);assert.equal(maximum,2);assert.deepEqual(sent.map(item=>item.text).sort(),['Synthetic answer A','Synthetic answer B']);
  const rows=fixture.logLines.map(line=>JSON.parse(line)),starts=rows.filter(row=>row.event==='ai_worker_started'),finishes=rows.filter(row=>row.event==='ai_worker_finished');
  assert.equal(starts.length,2);assert.equal(finishes.length,2);assert.equal(new Set(starts.map(row=>row.correlation_id)).size,2);
  assert.deepEqual(starts.map(row=>row.correlation_id).sort(),finishes.map(row=>row.correlation_id).sort());
  for(const start of starts){assert.match(start.correlation_id,/^[a-f0-9-]{36}$/i);assert(rows.some(row=>row.event==='provider_request_complete'&&row.provider==='gemini'&&row.correlation_id===start.correlation_id),'legacy AI provider log inherits its worker execution correlation ID');}
  assert(rows.every(row=>!Object.hasOwn(row,'jobId')&&!Object.hasOwn(row,'chatId')&&!Object.hasOwn(row,'text')));
  const serializedLogs=fixture.logLines.join('');for(const privateText of ['Synthetic question A','Synthetic question B','Synthetic answer A','Synthetic answer B'])assert(!serializedLogs.includes(privateText));
 }finally{gate.resolve();}
});

test('jobs in one conversation remain sequential while later inbound context supersedes an older response',async t=>{
 const firstGate=deferred(),firstStarted=deferred(),generated=[],sent=[];
 const providerFetch=async(url,options={})=>{
  if(String(url).includes('generateContent')){
   const prompt=JSON.parse(options.body).contents[0].parts[0].text;generated.push(prompt);
   if(generated.length===1){firstStarted.resolve();await firstGate.promise;return aiResponse('Synthetic stale answer');}
   return aiResponse(prompt.includes('second synthetic message')?'Synthetic answer to second message':'Synthetic unexpected answer');
  }
  if(String(url).includes('sendMessage')){sent.push(JSON.parse(options.body));return response({ok:true,result:{message_id:sent.length+800}});}
  throw Error('unexpected_synthetic_request');
 };
 const fixture=await startFixture({fetch:providerFetch,concurrency:2});t.after(fixture.close);
 try{
  await fixture.incoming(1101,4201,'first synthetic message');await firstStarted.promise;
  await fixture.incoming(1102,4201,'second synthetic message');await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(generated.length,1,'a second job for an active conversation must not be claimed');
  firstGate.resolve();await until(()=>generated.length===2);await until(()=>sent.length===1);
  assert.equal(sent[0].text,'Synthetic answer to second message');assert(!sent.some(item=>item.text==='Synthetic stale answer'));
 }finally{firstGate.resolve();}
});

test('429 and timeout responses retry with bounded backoff; timing stays in synthetic job metadata',async t=>{
 let aiCalls=0;const sent=[];
 const providerFetch=async(url,options={})=>{
  if(String(url).includes('generateContent')){
   aiCalls++;if(aiCalls===1)return response({error:'synthetic rate limit'},429);
   if(aiCalls===2)throw Object.assign(new Error('synthetic timeout'),{name:'TimeoutError'});
   return aiResponse('Synthetic response after retry');
  }
  if(String(url).includes('sendMessage')){sent.push(JSON.parse(options.body));return response({ok:true,result:{message_id:900}});}
  throw Error('unexpected_synthetic_request');
 };
 const fixture=await startFixture({fetch:providerFetch,concurrency:1});t.after(fixture.close);
 await fixture.incoming(1201,4301,'Synthetic retry question');
 await until(()=>sent.length===1,12000);
 const state=JSON.parse(fs.readFileSync(fixture.file,'utf8')),job=state.jobs.find(row=>row.updateId===1201);
 assert.equal(aiCalls,3);assert.equal(job.generationAttempts,3);assert.equal(job.stage,'done');assert.equal(sent.length,1);
 assert(Number.isSafeInteger(job.lastQueueWaitMs)&&job.lastQueueWaitMs>=0);assert(Number.isSafeInteger(job.lastGenerationLatencyMs)&&job.lastGenerationLatencyMs>=0);assert(Number.isSafeInteger(job.lastSendLatencyMs)&&job.lastSendLatencyMs>=0);assert(job.createdAt);
});

test('expired generation leases are recovered, while expired sends are frozen as unknown',async t=>{
 const now=Date.now(),past=new Date(now-10_000).toISOString(),initialState={updates:[],conversations:{
  '4401':{id:'4401',name:'Synthetic generation',channel:'telegram',channelAddress:'4401',providerConversationId:'4401',mode:'ai',modeVersion:0,messages:[{id:'1501',direction:'in',author:'patient',channel:'telegram',text:'Synthetic recoverable question',at:past}]},
  '4402':{id:'4402',name:'Synthetic send',channel:'telegram',channelAddress:'4402',providerConversationId:'4402',mode:'ai',modeVersion:0,messages:[{id:'1502',direction:'in',author:'patient',channel:'telegram',text:'Synthetic possibly sent question',at:past}]}
 },sends:{auto_1502:{chatId:'4402',status:'pending',at:past}},jobs:[
  {id:'job_crashed_generation',chatId:'4401',updateId:1501,kind:'reply',settingsVersion:0,stage:'generating',owner:'crashed-worker',leaseUntil:now-1000,generationAttempts:0,createdAt:past},
  {id:'job_crashed_send',chatId:'4402',updateId:1502,kind:'reply',settingsVersion:0,stage:'sending',owner:'crashed-sender',leaseUntil:now-1000,sendKey:'auto_1502',sendAttempts:1,createdAt:past}
 ]};
 let aiCalls=0;const sent=[];
 const providerFetch=async(url,options={})=>{
  if(String(url).includes('generateContent')){aiCalls++;return aiResponse('Synthetic recovered response');}
  if(String(url).includes('sendMessage')){sent.push(JSON.parse(options.body));return response({ok:true,result:{message_id:901}});}
  throw Error('unexpected_synthetic_request');
 };
 const fixture=await startFixture({fetch:providerFetch,concurrency:2,initialState});t.after(fixture.close);
 await until(()=>sent.length===1,7000);
 const state=JSON.parse(fs.readFileSync(fixture.file,'utf8')),recovered=state.jobs.find(row=>row.id==='job_crashed_generation'),unknown=state.jobs.find(row=>row.id==='job_crashed_send');
 assert.equal(aiCalls,1);assert.equal(sent.length,1);assert.equal(recovered.stage,'done');assert.equal(recovered.generationAttempts,1);assert.equal(unknown.stage,'unknown');assert.equal(state.sends.auto_1502.status,'unknown');assert.equal(state.conversations['4402'].waitingPaused,true);
});
