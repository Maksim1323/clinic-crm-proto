'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createServer}=require('../src/app');
const identity=require('../src/workflow/identity');
const provider=require('../src/workflow/tenant-ai-provider');

const ORG_A='org_'+'a'.repeat(32),ORG_B='org_'+'b'.repeat(32),KEY=Buffer.alloc(32,0x2c),KEY_HEX=KEY.toString('hex');
function clinic(organizationId,login,name,{unknownJob=false}={}){
 const state={updates:[],conversations:{'42':{id:'42',name:'Синтетический диалог',channel:'telegram',mode:unknownJob?'waiting':'ai',modeVersion:2,waitingPaused:unknownJob,messages:[{id:'101',direction:'in',author:'patient',channel:'telegram',text:'Синтетическое входящее сообщение',at:'2026-12-09T00:00:00.000Z'}]}},jobs:[],sends:{}};
 const made=identity.bootstrap(state,{login,name},{salt:'0'.repeat(32),hash:'0'.repeat(64)});
 if(unknownJob){
  const jobId=organizationId===ORG_A?'job_unknown':'job_unknown_b';
  state.jobs.push({id:jobId,tenantId:organizationId,chatId:'42',updateId:101,kind:'reply',stage:'unknown',sendKey:'auto_101',lastInputId:'101',failureCode:'send_outcome_unknown',failureReason:'Результат отправки неизвестен',unknownAt:'2026-12-09T00:00:01.000Z'});
  state.sends.auto_101={tenantId:organizationId,chatId:'42',jobId,updateId:101,status:'unknown',provider:'telegram_bot_api',botId:'123456',botRevision:1,attempt:1,text:'Безопасный синтетический ответ',textHash:'a'.repeat(64),idempotencyKey:'auto_101',at:'2026-12-09T00:00:00.000Z',updatedAt:'2026-12-09T00:00:01.000Z'};
 }
 return {organizationId,state,token:made.token,user:made.user};
}
function fixtures({workerEnabled=false}={}){
 const a=clinic(ORG_A,'manager_a','Клиника А',{unknownJob:true}),b=clinic(ORG_B,'manager_b','Клиника Б',{unknownJob:true});
 const staff=identity.create(a.state,{login:'staff_a',name:'Сотрудник А',role:'administrator',secret:{salt:'0'.repeat(32),hash:'0'.repeat(64)}},a.user);
 const staffToken=identity.issue(a.state,a.state.staffUsers[staff.user.id]);
 const clinics=[a,b],calls=[];
 const store={ready:Promise.resolve(),kind:'synthetic-tenant',async check(){},async close(){},async transact(){throw Error('unscoped_transaction_forbidden');},async login(){return {status:401};},async register(){return {status:400,error:'not used'};},async transactByToken(token,fn){const target=clinics.find(item=>item.token===token||Object.hasOwn(item.state.staffSessions,identity.hash(token)));if(!target)throw Error('unauthorized');const draft=structuredClone(target.state),user=identity.resolve(draft,token);if(!user)throw Error('unauthorized');const result=fn(draft,user,{organizationId:target.organizationId,organizationName:target.user.name});if(result&&typeof result.then==='function')throw Error('async_transaction_forbidden');target.state=draft;return result;}};
 if(workerEnabled){store.transactForWorker=async()=>{throw Error('not used by API fixture');};store.pendingOrganizations=async()=>{calls.push('scan');return [];};}
 const registry={async ready(){},async statusForToken(token){if(!clinics.some(item=>item.token===token))throw Error('unauthorized');return {connected:true,status:'active'};},async channelReadyForToken(token){return clinics.some(item=>item.token===token);},async connectForToken(){return {connected:true,status:'active'};},async rotateForToken(){return {connected:true,status:'active'};},async disconnectForToken(){return {connected:false,status:'disabled'};},async reconcileForToken(){return {connected:true,status:'active'};},async processWebhook(){throw Error('not used');}};
 if(workerEnabled)registry.credentialsForWorker=async()=>null;
 const server=createServer({tenantStore:store,tenantBotRegistry:registry,env:{INTEGRATION_SECRETS_KEY:KEY_HEX},fetch:async()=>{throw Error('unexpected_network_call');}});
 return {a,b,staffToken,store,registry,server,calls};
}
function request(server,url,method='GET',data,token='',extraHeaders={}){
 const req=Readable.from(data===undefined?[]:[Buffer.from(JSON.stringify(data))]);req.method=method;req.url=url;req.headers={...(token?{authorization:'Bearer '+token}:{}),...extraHeaders};req.socket={remoteAddress:'tenant-ai-test'};
 return new Promise((resolve,reject)=>{const res={status:0,setHeader(){},writeHead(status){this.status=status;},end(body){try{resolve({status:this.status,data:JSON.parse(body)});}catch(error){reject(error);}}};Promise.resolve(server.listeners('request')[0](req,res)).catch(reject);});
}
function input(providerName='gemini',apiKey='clinic-a-api-key'){
 const empty=()=>({enabled:false,apiId:'',apiHash:'',session:'',groupId:'',accessToken:'',callbackSecret:'',confirmationToken:'',apiVersion:'',phoneNumberId:'',verifyToken:'',appSecret:'',address:'',clientId:'',clientSecret:'',refreshToken:'',appPassword:''});
 return {ai:{provider:providerName,geminiApiKey:providerName==='gemini'?apiKey:'',geminiModel:'gemini-2.5-flash',gigachatAuthKey:'',gigachatModel:'GigaChat',gigachatScope:'GIGACHAT_API_PERS',openaiApiKey:'',openaiModel:'',openaiBaseUrl:'https://api.openai.com/v1'},channels:{telegram:empty(),vk:empty(),gmail:empty(),mailru:empty(),whatsapp:empty()},clearSecrets:[],organizationId:ORG_B};
}
async function close(server){server.emit('close');await new Promise(resolve=>setImmediate(resolve));}

test('tenant bot and AI settings refuse reuse of one encryption key',async t=>{
 const f=fixtures(),sameKey=Buffer.from(Array.from({length:32},(_,index)=>index+1)).toString('hex');t.after(()=>close(f.server));await f.server.ready;
 assert.throws(()=>createServer({tenantStore:f.store,tenantBotRegistry:f.registry,env:{INTEGRATION_SECRETS_KEY:sameKey,TENANT_BOT_ENCRYPTION_KEY:sameKey},fetch:async()=>{throw Error('unexpected_network_call');}}),/tenant_encryption_keys_must_be_distinct/);
});
test('tenant provider API persists only encrypted, manager-owned, organization-bound settings',async t=>{
 const f=fixtures();t.after(()=>close(f.server));await f.server.ready;
 const before=await request(f.server,'/api/manage/integrations','GET',undefined,f.a.token);
 assert.equal(before.status,200);assert.equal(before.data.current.source,'tenant');assert.equal(before.data.current.encryptionReady,true);assert.equal(before.data.current.ai.geminiApiKeyConfigured,false);
 const saved=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:input()},f.a.token);
 assert.equal(saved.status,200);assert.equal(saved.data.current.ai.geminiApiKeyConfigured,true);assert(!Object.hasOwn(saved.data.current.ai,'geminiApiKey'));assert(!JSON.stringify(saved.data).includes('clinic-a-api-key'));
 assert(f.a.state.tenantAiProviderCipher);assert(!JSON.stringify(f.a.state).includes('clinic-a-api-key'));
 const decrypted=provider.open(KEY,ORG_A,f.a.state.tenantAiProviderCipher);assert.equal(decrypted.apiKey,'clinic-a-api-key');assert.throws(()=>provider.open(KEY,ORG_B,f.a.state.tenantAiProviderCipher),/tenant_ai_credentials_unavailable/);
 const bView=await request(f.server,'/api/manage/integrations','GET',undefined,f.b.token);assert.equal(bView.status,200);assert.equal(bView.data.current.ai.geminiApiKeyConfigured,false);assert.equal(f.b.state.tenantAiProviderCipher,undefined);
 const staffView=await request(f.server,'/api/manage/integrations','GET',undefined,f.staffToken);assert.equal(staffView.status,403);
 const badVersion=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:input()},f.a.token);assert.equal(badVersion.status,409);
});
test('tenant resume fails closed when the tenant worker is unavailable',async t=>{
 const f=fixtures();t.after(()=>close(f.server));await f.server.ready;
 const saved=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:input()},f.a.token);assert.equal(saved.status,200);
 const resumed=await request(f.server,'/api/telegram/conversations/42/resume','POST',{},f.a.token);assert.equal(resumed.status,503);assert.equal(f.a.state.conversations['42'].mode,'waiting');
});
test('tenant resume cannot enable AI on an unsupported stored channel',async t=>{
 const f=fixtures({workerEnabled:true});t.after(()=>close(f.server));await f.server.ready;
 f.a.state.conversations['vk_-99']={id:'vk_-99',name:'Synthetic old channel',channel:'vk',mode:'waiting',modeVersion:0,waitingPaused:true,messages:[],handoff:{reason:'Manual review',summary:'synthetic',at:'2026-12-09T00:00:00.000Z'}};
 const saved=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:input()},f.a.token);assert.equal(saved.status,200);
 const resumed=await request(f.server,'/api/telegram/conversations/vk_-99/resume','POST',{},f.a.token);assert.equal(resumed.status,503);assert.equal(f.a.state.conversations['vk_-99'].mode,'waiting');
});
test('tenant provider API refuses unsupported channel mutation and never accepts client tenant selection',async t=>{
 const f=fixtures();t.after(()=>close(f.server));await f.server.ready;
 const withChannel=input();withChannel.channels.telegram.enabled=true;
 const channelResult=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:withChannel},f.a.token);assert.equal(channelResult.status,400);assert.equal(f.a.state.tenantAiProviderCipher,undefined);
 const disabled=input();disabled.ai.autoReplyEnabled=false;
 const modeResult=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:disabled},f.a.token);assert.equal(modeResult.status,400);
 const foreign=await request(f.server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:input('gemini','clinic-a-api-key')},f.b.token);assert.equal(foreign.status,200);
 assert.equal(provider.open(KEY,ORG_B,f.b.state.tenantAiProviderCipher).apiKey,'clinic-a-api-key');assert.equal(f.a.state.tenantAiProviderCipher,undefined);
});
test('unknown sends are manager-only and tenant-scoped; send confirmation is durable and idempotent',async t=>{
 const f=fixtures();t.after(()=>close(f.server));await f.server.ready;
 const listing=await request(f.server,'/api/manage/ai-jobs','GET',undefined,f.a.token);assert.equal(listing.status,200);assert.equal(listing.data.items.length,1);assert.equal(listing.data.items[0].canReconcile,true);assert.equal(listing.data.items[0].canRetry,false);
 const denied=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'sent',confirmSent:true},f.staffToken);assert.equal(denied.status,403);
 const noAck=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'sent'},f.a.token);assert.equal(noAck.status,400);
 const wrongTenant=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'sent',confirmSent:true},f.b.token);assert.equal(wrongTenant.status,409);assert.equal(f.a.state.jobs[0].stage,'unknown');
 const retryWithoutWorker=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'not_sent',confirmNotSent:true},f.a.token);assert.equal(retryWithoutWorker.status,503);assert.equal(f.a.state.jobs[0].stage,'unknown');
 const reconciled=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'sent',confirmSent:true},f.a.token);assert.equal(reconciled.status,200);assert.equal(reconciled.data.status,'sent');
 assert.equal(f.a.state.jobs[0].stage,'sent');assert.equal(f.a.state.sends.auto_101.status,'sent');assert.equal(f.a.state.sends.auto_101.reviewOutcome,'sent');assert.equal(f.a.state.conversations['42'].messages.at(-1).deliveryReconciled,true);
 const repeated=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'sent',confirmSent:true},f.a.token);assert.equal(repeated.status,409);
 assert.equal(f.b.state.jobs[0].stage,'unknown');
});
test('confirmed not-sent result queues only the exact recorded text when a scheduler exists',async t=>{
 const f=fixtures({workerEnabled:true});t.after(()=>close(f.server));await f.server.ready;
 const listing=await request(f.server,'/api/manage/ai-jobs','GET',undefined,f.a.token);assert.equal(listing.data.items[0].canRetry,true);
 const response=await request(f.server,'/api/manage/ai-jobs/job_unknown/reconcile','POST',{outcome:'not_sent',confirmNotSent:true},f.a.token);
 assert.equal(response.status,200);assert.equal(response.data.status,'queued');
 assert.equal(f.a.state.sends.auto_101.status,'failed');assert.equal(f.a.state.sends.auto_101.manualConfirmedNotSent,true);assert.equal(f.a.state.sends.auto_101.reviewOutcome,'not_sent');
 assert.equal(f.a.state.jobs[0].stage,'queued');assert.equal(f.a.state.jobs[0].retryMode,'send');assert.equal(f.a.state.jobs[0].retryFromSendKey,'auto_101');assert.equal(f.a.state.jobs[0].nextAttemptAt>0,true);
 assert(f.calls.includes('scan'));
});
