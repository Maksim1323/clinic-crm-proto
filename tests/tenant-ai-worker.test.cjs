'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const providerSettings=require('../src/workflow/tenant-ai-provider');
const {createTenantAiWorker,constants}=require('../src/workflow/tenant-ai-worker');

const ORG_A='org_'+'a'.repeat(32),ORG_B='org_'+'b'.repeat(32),key=Buffer.alloc(32,0x4a),BOT_ID='123456',BOT_TOKEN=BOT_ID+':'+'x'.repeat(35);
const SAFE_REPLY='Подскажите, пожалуйста, какая услуга вас интересует?';
function providerBox(organizationId=ORG_A){
 return providerSettings.seal(key,organizationId,{version:1,provider:'gemini',apiKey:'synthetic-provider-key',model:'gemini-2.5-flash',baseUrl:'https://api.openai.com/v1',scope:'GIGACHAT_API_PERS',updatedAt:'2026-12-09T00:00:00.000Z',updatedBy:'manager'});
}
function baseState({organizationId=ORG_A,stage='queued',mode='ai',waitingPaused=false,leaseUntil=0,includeForeign=false}={}){
 const state={
  updates:[101],
  conversations:{
   '42':{id:'42',name:'Синтетический диалог',channel:'telegram',channelAddress:'42',providerConversationId:'42',mode,modeVersion:2,waitingPaused,messages:[{id:'101',direction:'in',author:'patient',channel:'telegram',text:'Какая стоимость консультации?',at:'2026-12-09T00:00:00.000Z'}],handoff:mode==='waiting'?{reason:'Нужна проверка',summary:'Синтетическое сообщение',at:'2026-12-09T00:00:00.000Z'}:null}
  },
  jobs:[{id:'job_synthetic',tenantId:organizationId,chatId:'42',updateId:101,kind:'reply',settingsVersion:0,stage,leaseUntil}],
  sends:{},
  tenantAiProviderCipher:providerBox(organizationId)
 };
 if(includeForeign){state.conversations['99']={id:'99',name:'Другой tenant',channel:'telegram',mode:'ai',modeVersion:0,messages:[{id:'501',direction:'in',text:'Чужой диалог'}]};state.jobs.push({id:'foreign-job',tenantId:ORG_B,chatId:'99',updateId:501,settingsVersion:0,stage:'queued'});}
 return state;
}
function memoryStore(initial,organizationId=ORG_A){
 let state=structuredClone(initial),transactions=[];
 return {get state(){return structuredClone(state);},get transactions(){return transactions.slice();},async transactForWorker(requested,fn,binding=null){
  assert.equal(requested,organizationId,'worker store must receive the tenant ID supplied by the scheduler');
  if(binding&&(!binding||binding.botId!==BOT_ID||binding.revision!==1))throw Error('tenant_ai_bot_changed');
  const draft=structuredClone(state);transactions.push({organizationId:requested,binding:binding&&{...binding}});
  const result=fn(draft,'Синтетическая клиника',{organizationId:requested,organizationName:'Синтетическая клиника',bot:binding&&{...binding}});
  if(result&&typeof result.then==='function')throw Error('async_transaction_forbidden');
  state=draft;return result;
 }};
}
function response(data,status=200){return {ok:status>=200&&status<300,status,json:async()=>data};}
function makeFetch({aiResponses=[],telegram='sent'}={}){
 const calls={ai:[],telegram:[]};let aiIndex=0;
 const fetch=async(url,options={})=>{
  const value=String(url);
  if(value.startsWith('https://generativelanguage.googleapis.com/')){
   calls.ai.push({url:value,options});const next=aiResponses[Math.min(aiIndex++,aiResponses.length-1)];
   if(next instanceof Error)throw next;
   if(typeof next==='function')return next(value,options);
   return response({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(next||{action:'reply',reply:SAFE_REPLY,reason:'',summary:''})}]}}]});
  }
  if(value.startsWith('https://api.telegram.org/')){
   calls.telegram.push({url:value,options,body:JSON.parse(options.body||'{}')});
   if(telegram instanceof Error)throw telegram;
   if(telegram==='sent')return response({ok:true,result:{message_id:909}});
   if(telegram==='429')return response({ok:false,error_code:429,description:'Too Many Requests'});
   if(telegram==='rejected')return response({ok:false,error_code:400,description:'Bad Request'});
   if(typeof telegram==='function')return telegram(value,options);
   return response(telegram);
  }
  throw Error('unexpected_external_host');
 };
 return {fetch,calls};
}
function registry(){return {async credentialsForWorker(organizationId){return organizationId===ORG_A?{organizationId,botId:BOT_ID,revision:1,token:BOT_TOKEN}:null;}};}
function workerFor(store,wire,{now=()=>1_800_000_000_000,...options}={}){
 return createTenantAiWorker({store,botRegistry:registry(),key,fetch:wire.fetch,now,aiTimeoutMs:10_000,onError:()=>{},...options});
}
test('tenant queue claims report synthetic queue age without task identifiers',async()=>{
 const now=1_800_000_000_000,state=baseState();state.jobs[0].createdAt=new Date(now-9_000).toISOString();
 const store=memoryStore(state),wire=makeFetch(),metrics=[],worker=workerFor(store,wire,{now:()=>now,onMetric:value=>metrics.push(value)});
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'sent'});
 assert.deepEqual(metrics,[{event:'tenant_ai_job_claimed',queueWaitMs:9_000}]);
 assert.equal(wire.calls.ai.length,1);assert.equal(wire.calls.telegram.length,1);
});

test('worker constructor accepts isolated runtime dependencies and applies bounded limits',()=>{
 const store=memoryStore(baseState()),wire=makeFetch();
 const worker=workerFor(store,wire);
 assert.equal(worker.constants.leaseMs,constants.LEASE_MS);
 assert.equal(worker.constants.maxGenerationAttempts,constants.MAX_GENERATION_ATTEMPTS);
 assert.equal(worker.constants.maxSendRetries,constants.MAX_SEND_RETRIES);
 assert.throws(()=>createTenantAiWorker({store,botRegistry:registry(),key:Buffer.alloc(16),fetch:wire.fetch}),/tenant_ai_encryption_key_unavailable/);
});
test('worker generates once, durably records a pending send, then records a confirmed Telegram delivery',async()=>{
 const store=memoryStore(baseState({includeForeign:true})),wire=makeFetch(),worker=workerFor(store,wire);
 const result=await worker.runOnce(ORG_A);assert.deepEqual(result,{status:'sent'});
 assert.equal(wire.calls.ai.length,1);assert.equal(wire.calls.telegram.length,1);assert.match(wire.calls.telegram[0].url,/^https:\/\/api\.telegram\.org\/bot123456:/);assert.equal(wire.calls.telegram[0].body.chat_id,'42');assert.equal(wire.calls.telegram[0].body.text,SAFE_REPLY);
 const saved=store.state,job=saved.jobs.find(row=>row.id==='job_synthetic'),ledger=saved.sends.auto_101;
 assert.equal(job.stage,'sent');assert.equal(ledger.status,'sent');assert.equal(ledger.provider,'telegram_bot_api');assert.equal(ledger.botId,BOT_ID);assert.equal(ledger.attempt,1);assert.equal(ledger.text,SAFE_REPLY);assert.equal(ledger.textHash.length,64);
 assert.deepEqual(saved.conversations['42'].messages.at(-1),{id:'909',direction:'out',author:'ai',text:SAFE_REPLY,at:new Date(1_800_000_000_000).toISOString(),channel:'telegram'});
 assert.equal(saved.jobs.find(row=>row.id==='foreign-job').stage,'queued','a foreign tenant job is never claimed');
 assert(store.transactions.every(row=>row.organizationId===ORG_A));assert(!JSON.stringify(saved).includes('synthetic-provider-key'));
});
test('provider 5xx failures use bounded backoff and retry generation without creating a send record',async()=>{
 const store=memoryStore(baseState()),wire=makeFetch({aiResponses:[async()=>response({message:'ignored'},503),null]});let clock=1_800_000_000_000;const worker=workerFor(store,wire,{now:()=>clock,maxGenerationAttempts:2});
 const first=await worker.runOnce(ORG_A);assert.equal(first.status,'retry');assert.equal(store.state.jobs[0].stage,'queued');assert.equal(store.state.jobs[0].nextAttemptAt,clock+1000);assert.deepEqual(store.state.sends,{});assert.equal(wire.calls.telegram.length,0);
 clock+=999;assert.deepEqual(await worker.runOnce(ORG_A),{status:'idle'});clock++;
 const second=await worker.runOnce(ORG_A);assert.deepEqual(second,{status:'sent'});assert.equal(wire.calls.ai.length,2);assert.equal(store.state.jobs[0].generationAttempts,2);
});
test('a lost tenant encryption key fails closed without treating stored credentials as unconfigured',async()=>{
 const store=memoryStore(baseState()),wire=makeFetch(),worker=workerFor(store,wire,{key:null});
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'idle'});assert.equal(store.state.jobs[0].stage,'dead_letter');assert.equal(store.state.jobs[0].failureCode,'tenant_ai_credentials_unavailable');assert.equal(wire.calls.ai.length,0);assert.equal(wire.calls.telegram.length,0);
});
test('a failed generation reaches a bounded dead letter and creates a safe staff handoff',async()=>{
 const store=memoryStore(baseState()),wire=makeFetch({aiResponses:[async()=>response({},503)]}),worker=workerFor(store,wire,{maxGenerationAttempts:1});
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'dead_letter'});
 const saved=store.state;assert.equal(saved.jobs[0].stage,'dead_letter');assert.equal(saved.jobs[0].failureCode,'ai_provider_error');assert.equal(saved.conversations['42'].mode,'waiting');assert.equal(saved.conversations['42'].waitingPaused,true);assert.equal(wire.calls.telegram.length,0);
});
test('unknown Telegram outcome is frozen for human reconciliation and never automatically resent',async()=>{
 const store=memoryStore(baseState()),wire=makeFetch({telegram:Object.assign(Error('synthetic reset'),{code:'ECONNRESET'})}),worker=workerFor(store,wire);
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'unknown'});
 let saved=store.state;assert.equal(saved.jobs[0].stage,'unknown');assert.equal(saved.sends.auto_101.status,'unknown');assert.equal(saved.conversations['42'].mode,'waiting');assert.equal(saved.conversations['42'].waitingPaused,true);
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'idle'});assert.equal(wire.calls.telegram.length,1);assert.equal(wire.calls.ai.length,1);
});
test('expired sending leases become unknown instead of being replayed',async()=>{
 const state=baseState({stage:'sending',mode:'waiting',waitingPaused:true,leaseUntil:500}),job=state.jobs[0];job.owner='expired-worker';job.sendKey='auto_101';job.sendAttempts=1;
 state.sends.auto_101={tenantId:ORG_A,chatId:'42',jobId:job.id,updateId:101,status:'pending',at:'2026-12-09T00:00:00.000Z',provider:'telegram_bot_api',botId:BOT_ID,botRevision:1,attempt:1,text:SAFE_REPLY,textHash:require('node:crypto').createHash('sha256').update(SAFE_REPLY).digest('hex'),idempotencyKey:'auto_101'};
 const store=memoryStore(state),wire=makeFetch(),worker=workerFor(store,wire,{now:()=>1000});
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'idle'});assert.equal(store.state.jobs[0].stage,'unknown');assert.equal(store.state.sends.auto_101.status,'unknown');assert.equal(wire.calls.telegram.length,0);
});
test('a sending job without a valid lease fails closed as unknown instead of blocking the tenant forever',async()=>{
 const state=baseState({stage:'sending',mode:'waiting',waitingPaused:true}),job=state.jobs[0];delete job.leaseUntil;job.owner='legacy-worker';job.sendKey='auto_101';job.sendAttempts=1;
 state.sends.auto_101={tenantId:ORG_A,chatId:'42',jobId:job.id,updateId:101,status:'pending',at:'2026-12-09T00:00:00.000Z',provider:'telegram_bot_api',botId:BOT_ID,botRevision:1,attempt:1,text:SAFE_REPLY,textHash:require('node:crypto').createHash('sha256').update(SAFE_REPLY).digest('hex'),idempotencyKey:'auto_101'};
 const store=memoryStore(state),wire=makeFetch(),worker=workerFor(store,wire,{now:()=>1000});
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'idle'});assert.equal(store.state.jobs[0].stage,'unknown');assert.equal(store.state.sends.auto_101.status,'unknown');assert.equal(wire.calls.telegram.length,0);
});
test('manual not-sent confirmation retries the recorded text with a new key and skips generation',async()=>{
 const state=baseState({stage:'queued',mode:'waiting',waitingPaused:true}),job=state.jobs[0];job.lastInputId='101';job.sendAttempts=1;job.retryMode='send';job.retryFromSendKey='auto_101';
 state.sends.auto_101={tenantId:ORG_A,chatId:'42',jobId:job.id,updateId:101,status:'failed',manualConfirmedNotSent:true,text:SAFE_REPLY,textHash:require('node:crypto').createHash('sha256').update(SAFE_REPLY).digest('hex'),idempotencyKey:'auto_101',provider:'telegram_bot_api',botId:BOT_ID,botRevision:1,attempt:1};
 const store=memoryStore(state),wire=makeFetch(),worker=workerFor(store,wire);
 assert.deepEqual(await worker.runOnce(ORG_A),{status:'sent'});assert.equal(wire.calls.ai.length,0);assert.equal(wire.calls.telegram.length,1);assert.equal(wire.calls.telegram[0].body.text,SAFE_REPLY);
 const saved=store.state;assert.equal(saved.sends.auto_101.status,'failed');assert.equal(saved.sends.auto_101_r2.status,'sent');assert.equal(saved.sends.auto_101_r2.retryOf,'auto_101');assert.equal(saved.jobs[0].sendAttempts,2);
});
test('notice sends use a new durable key for a bounded Telegram 429 retry',async()=>{
 const state=baseState({stage:'queued',mode:'waiting'}),job=state.jobs[0],conversation=state.conversations['42'];job.id='notice_synthetic';job.kind='notice';delete job.updateId;delete job.settingsVersion;conversation.handoff={reason:'Синтетическая передача сотруднику',summary:'Синтетический контекст',at:'2026-12-09T00:00:00.000Z'};
 let telegramAttempt=0,clock=1_800_000_000_000;const wire=makeFetch({telegram:()=>++telegramAttempt===1?response({ok:false,error_code:429}):response({ok:true,result:{message_id:910}})}),store=memoryStore(state),worker=workerFor(store,wire,{now:()=>clock});
 const first=await worker.runOnce(ORG_A);assert.equal(first.status,'retry');assert.equal(store.state.jobs[0].stage,'queued');assert.equal(store.state.jobs[0].retryFromSendKey,'notice_synthetic');assert.equal(store.state.sends.notice_synthetic.status,'failed');
 clock+=1000;assert.deepEqual(await worker.runOnce(ORG_A),{status:'sent'});assert.equal(telegramAttempt,2);assert.equal(store.state.jobs[0].stage,'sent');assert.equal(store.state.sends.notice_synthetic_r2.status,'sent');assert.equal(store.state.sends.notice_synthetic_r2.retryOf,'notice_synthetic');assert.equal(store.state.conversations['42'].messages.at(-1).id,'910');
});
test('send failures with known Telegram rejection are retryable only for explicit 429 responses',async()=>{
 const state=baseState({stage:'queued',mode:'waiting',waitingPaused:false}),job=state.jobs[0];job.kind='waiting_reply';job.reply=SAFE_REPLY;
 const store=memoryStore(state),wire=makeFetch({telegram:'429'}),worker=workerFor(store,wire,{now:()=>1000});
 const result=await worker.runOnce(ORG_A);assert.equal(result.status,'retry');const saved=store.state;
 assert.equal(saved.sends.auto_101.status,'failed');assert.equal(saved.sends.auto_101.retryable,true);assert.equal(saved.jobs[0].stage,'queued');assert.equal(saved.jobs[0].retryMode,'send');assert.equal(saved.jobs[0].nextAttemptAt,2000);
});
