'use strict';
// Direct handler tests with synthetic in-memory adapters: no listening server,
// actual PostgreSQL or external network. This is not a production isolation test.
const {test}=require('node:test'),assert=require('node:assert/strict'),{Readable}=require('node:stream');
const {createServer}=require('../src/app');const identity=require('../src/workflow/identity');const manual=require('../src/workflow/manual-records');
function request(server,url,method='GET',data,token='',extraHeaders={}){
 const req=Readable.from(data?[Buffer.from(JSON.stringify(data))]:[]);req.method=method;req.url=url;req.headers={...(token?{authorization:'Bearer '+token}:{}),...extraHeaders};req.socket={remoteAddress:'unit'};
 return new Promise((resolve,reject)=>{const res={status:0,setHeader(){},writeHead(status){this.status=status;},end(body){try{resolve({status:this.status,data:JSON.parse(body)});}catch(e){reject(e);}}};Promise.resolve(server.listeners('request')[0](req,res)).catch(reject);});
}
function fixtures(){
 const make=(login,name,id,chatText)=>{const state={updates:[],conversations:{'42':{id:'42',name:'Тест',messages:[{id:'1',direction:'in',text:chatText}] }},sends:{},jobs:[]};const created=identity.bootstrap(state,{login,name},{salt:'0'.repeat(32),hash:'0'.repeat(64)});const actor=state.staffUsers[created.user.id];
  const record={name,phone:id==='p_'+'a'.repeat(32)?'111':'222',stageNum:1,history:[]};assert.equal(manual.save(state,'patient',id,{expectedVersion:null,record},actor).status,200);return {state,token:created.token,user:created.user};};
 const aid='p_'+'a'.repeat(32),bid='p_'+'b'.repeat(32),a=make('one','Клиника Один',aid,'Сообщение Один'),b=make('two','Клиника Два',bid,'Сообщение Два');
 b.state.conversations['99']={id:'99',name:'Чужой диалог',messages:[]};a.state.aiSettingsVersions=[{version:1,config:{facts:{name:'Один'},rules:[]}}];b.state.aiSettingsVersions=[{version:1,config:{facts:{name:'Два'},rules:[]}}];
 let directCalls=0,networkCalls=0;const registeredLogins=new Set();const store={ready:Promise.resolve(),kind:'synthetic',async check(){},async close(){},async transact(){directCalls++;throw Error('unscoped');},async login(login,password,name){return login==='one'&&password==='pass'&&name==='Один'?{status:200,user:a.user,token:a.token}:{status:401};},async register(data){if(!data||typeof data.organizationName!=='string'||!data.organizationName.trim())return {status:400,error:'Укажите название клиники.'};const issue=identity.credentials(data.login,data.name,data.password);if(issue)return {status:400,error:issue};const key=data.login.toLowerCase();if(registeredLogins.has(key)||[a,b].some(x=>Object.values(x.state.staffUsers).some(u=>u.login.toLowerCase()===key)))return {status:409,error:'Такой логин уже занят.'};registeredLogins.add(key);return {status:200,user:{id:'u_'+String(registeredLogins.size).padStart(32,'0'),login:data.login,name:data.name,role:'manager',active:true,passwordRevision:'synthetic',preferences:{},cardDisplay:{defaults:{},overrides:{}}},token:'r'.repeat(43)};},async transactByToken(token,fn){const target=[a,b].find(x=>x.token===token);if(!target)throw Error('unauthorized');const next=structuredClone(target.state),user=identity.resolve(next,token);if(!user)throw Error('unauthorized');const result=fn(next,user);target.state=next;return result;}};
 return {a,b,aid,bid,store,directCalls:()=>directCalls,networkCalls:()=>networkCalls,fetch:async()=>{networkCalls++;throw Error('unexpected_network');}};
}
test('tenant API resolves scope from session and blocks shared global resources',async()=>{
 const f=fixtures();let scheduleCalls=0;const server=createServer({tenantStore:f.store,env:{STAFF_PASSWORD_VAULT_KEY:'a1'.repeat(32),INTEGRATION_SECRETS_KEY:'b2'.repeat(32),GEMINI_API_KEY:'synthetic-global-key'},fetch:f.fetch,externalScheduleDependencies:{fetch:async()=>{scheduleCalls++;throw Error('unexpected_external_schedule_call');}}});try{
 assert.equal((await request(server,'/health')).status,200);const status=await request(server,'/api/auth/status');assert.equal(status.data.clinicNameRequired,true);assert.equal(status.data.registrationAvailable,true);
 assert.equal((await request(server,'/api/auth/login','POST',{login:'one',password:'pass'})).status,400);assert.equal((await request(server,'/api/auth/login','POST',{login:'one',password:'pass',clinicName:'wrong'})).status,401);assert.equal((await request(server,'/api/auth/login','POST',{login:'one',password:'pass',clinicName:'Один'})).status,200);
 const channels=await request(server,'/api/channels','GET',null,f.a.token);assert.equal(channels.status,200);assert.equal(channels.data.aiAutoReplyEnabled,true);assert(channels.data.items.every(item=>!item.configured&&!item.enabled));
 for(const token of [f.a.token,f.b.token]){
  assert.equal((await request(server,'/api/manage/integrations','GET',null,token)).status,503);
  assert.equal((await request(server,'/api/manage/integrations','PUT',{expectedVersion:0,settings:{}},token)).status,503);
  for(const [url,method,data] of [['/api/external-schedule','GET'],['/api/external-schedule/catalog','GET'],['/api/manage/external-schedule','POST',{}],['/api/manage/external-schedule/demo-visit-1','PUT',{}],['/api/manage/external-schedule/demo-visit-1','DELETE']])assert.equal((await request(server,url,method,data,token)).status,503,method+' '+url);
 }
 assert.equal(scheduleCalls,0,'shared demo schedule never receives tenant requests');assert.equal(f.a.state.integrationSettingsCipher,undefined);assert.equal(f.b.state.integrationSettingsCipher,undefined);
 const invalidRegistration=await request(server,'/api/auth/register','POST',{});assert.equal(invalidRegistration.status,400);
 const registration=await request(server,'/api/auth/register','POST',{organizationName:'Новая клиника',login:'new_manager',name:'Новый управляющий',password:'strong-password-123'});assert.equal(registration.status,200);assert.equal(registration.data.user.role,'manager');assert.equal(registration.data.user.login,'new_manager');assert.equal(registration.data.token,'r'.repeat(43));
 const duplicateRegistration=await request(server,'/api/auth/register','POST',{organizationName:'Ещё одна',login:'NEW_MANAGER',name:'Другой управляющий',password:'strong-password-123'});assert.equal(duplicateRegistration.status,409);
 assert.equal((await request(server,'/api/auth/bootstrap','POST',{})).status,403);assert.equal((await request(server,'/api/telegram/webhook','POST',{})).status,503);assert.equal((await request(server,'/api/setup-webhook','POST',{},f.a.token)).status,503);
 assert.equal((await request(server,'/api/manual')).status,401);
 const one=await request(server,'/api/manual?tenant_id=other','GET',null,f.a.token),two=await request(server,'/api/manual?tenant_id=other','GET',null,f.b.token);assert.deepEqual(one.data.patients.map(x=>x.id),[f.aid]);assert.deepEqual(two.data.patients.map(x=>x.id),[f.bid]);
 assert.equal((await request(server,'/api/manual/patients/'+f.bid,'PUT',{tenant_id:'other',expectedVersion:1,record:{name:'Попытка',phone:'123',stageNum:1,history:[]}},f.a.token)).status,409);assert.equal(f.b.state.manualPatients[f.bid].name,'Клиника Два');
 assert.equal((await request(server,'/api/telegram/conversations/99?tenant_id=other','GET',null,f.a.token)).status,404);
 const conversationA=await request(server,'/api/telegram/conversations/42','GET',null,f.a.token),conversationB=await request(server,'/api/telegram/conversations/42','GET',null,f.b.token);assert.equal(conversationA.data.messages[0].text,'Сообщение Один');assert.equal(conversationB.data.messages[0].text,'Сообщение Два');assert.equal(conversationA.data.aiConfigured,false,'global AI credentials must not activate in tenant mode');assert.equal(conversationB.data.aiConfigured,false,'global AI credentials must not activate for any tenant');
 assert.deepEqual((await request(server,'/api/staff','GET',null,f.a.token)).data.map(x=>x.name),['Клиника Один']);
 assert.equal((await request(server,'/api/manage/staff/'+f.b.user.id,'POST',{tenant_id:'other',active:false},f.a.token)).status,404);assert.equal(f.b.state.staffUsers[f.b.user.id].active,true);
 const audit=await request(server,'/api/manage/audit','GET',null,f.a.token);assert(!JSON.stringify(audit.data).includes('Клиника Два'));
 const search=await request(server,'/api/patients/search?q='+encodeURIComponent('Клиника Два'),'GET',null,f.a.token);assert.deepEqual(search.data.items,[]);
 const taskId='t_'+'c'.repeat(32),foreignTask=await request(server,'/api/manual/tasks/'+taskId,'PUT',{expectedVersion:null,record:{title:'Test',patientId:f.bid}},f.a.token);assert.equal(foreignTask.status,400);
 assert.equal((await request(server,'/api/manage/staff-credentials','GET',null,f.a.token)).status,200);
 assert.equal((await request(server,'/api/manage/ai-settings','GET',null,f.a.token)).data.current.config.facts.name,'Один');assert.equal((await request(server,'/api/manage/ai-settings','GET',null,f.b.token)).data.current.config.facts.name,'Два');
 assert.equal((await request(server,'/api/telegram/conversations/42/send','POST',{requestId:'a'.repeat(32),text:'hello'},f.a.token)).status,503);assert.equal((await request(server,'/api/telegram/conversations/42/resume','POST',{},f.a.token)).status,503);
 assert.equal((await request(server,'/api/assistant/command','POST',{text:'перескажи диалог',chatId:'42'},f.a.token)).status,503);
 assert.equal(f.directCalls(),0);assert.equal(f.networkCalls(),0);
 await request(server,'/api/auth/logout','POST',{},f.a.token);assert.equal((await request(server,'/api/manual','GET',null,f.a.token)).status,401);assert.equal((await request(server,'/api/manual','GET',null,f.b.token)).status,200);
 }finally{server.emit('close');}
});
test('tenant mode does not create process-wide background worker timers',async()=>{
 const f=fixtures(),originalSetInterval=global.setInterval;let intervals=0,server;
 global.setInterval=(...args)=>{intervals++;return originalSetInterval(...args);};
 try{server=createServer({tenantStore:f.store,env:{}});}finally{global.setInterval=originalSetInterval;}
 try{await server.ready;assert.equal(intervals,0);}finally{server.emit('close');}
});
test('tenant mode rejects global bot, global webhook and simulated adapters',()=>{
 const f=fixtures();for(const options of [{tenantStore:f.store,env:{TELEGRAM_BOT_TOKEN:'fake'}},{tenantStore:f.store,env:{TELEGRAM_WEBHOOK_SECRET:'fake'}},{tenantStore:f.store,testStore:{},env:{}},{tenantStore:f.store,testOrganizations:{},env:{}}])assert.throws(()=>createServer(options),/unsafe_tenant_configuration/);
 const ignoresAutoReplyEnv=createServer({tenantStore:f.store,env:{AI_AUTO_REPLY:'false'}});assert.ok(ignoresAutoReplyEnv);ignoresAutoReplyEnv.emit('close');
});
test('tenant public registration applies the unauthenticated per-address rate limit',async()=>{
 const f=fixtures(),server=createServer({tenantStore:f.store,env:{}});try{
  for(let i=0;i<10;i++)assert.notEqual((await request(server,'/api/auth/register','POST',{})).status,429);
  assert.equal((await request(server,'/api/auth/register','POST',{})).status,429);
 }finally{server.emit('close');}
});
test('tenant bot management API is session-scoped and its signed route ignores tenant IDs in webhook bodies',async()=>{
 const f=fixtures(),calls=[],route='R'.repeat(43),secret='S'.repeat(43),routes=new Map([[route,{clinic:f.a,secret}]]);
 const registry={
  async ready(){},
  async statusForToken(token){const clinic=[f.a,f.b].find(x=>x.token===token);if(!clinic)throw Error('unauthorized');return {connected:clinic===f.a,status:clinic===f.a?'active':'not_configured'};},
  async connectForToken(token,botToken,options){calls.push(['connect',token,botToken,options]);return {connected:true,status:'active'};},
  async rotateForToken(token,botToken,options){calls.push(['rotate',token,botToken,options]);return {connected:true,status:'active'};},
  async disconnectForToken(token,options){calls.push(['disconnect',token,options]);return {connected:false,status:'disabled'};},
  async reconcileForToken(token){calls.push(['reconcile',token]);return {connected:true,status:'active'};},
  async processWebhook(receivedRoute,receivedSecret,update,processUpdate){const found=routes.get(receivedRoute);if(!found||receivedSecret!==found.secret)throw Error('invalid_webhook');const next=structuredClone(found.clinic.state),result=processUpdate(next,update,{organizationId:'org_'+'a'.repeat(32),botId:'123456',botRevision:1,botStatus:'active',routeStatus:'active',routeId:receivedRoute});found.clinic.state=next;return result;}
 };
 const server=createServer({tenantStore:f.store,tenantBotRegistry:registry,env:{}});try{
  assert.equal((await request(server,'/api/manage/telegram/bot')).status,401);
  assert.deepEqual((await request(server,'/api/manage/telegram/bot','GET',null,f.a.token)).data,{connected:true,status:'active'});
  const invalid=await request(server,'/api/manage/telegram/bot','POST',{botToken:'123456:'+'a'.repeat(35),organizationId:f.bid},f.a.token);assert.equal(invalid.status,400);assert.equal(calls.length,0);
  assert.equal((await request(server,'/api/manage/telegram/bot','POST',{botToken:'123456:'+'a'.repeat(35),replaceExistingWebhook:true},f.a.token)).status,200);
  assert.deepEqual(calls[0],['connect',f.a.token,'123456:'+'a'.repeat(35),{replaceExistingWebhook:true}]);
  assert.equal((await request(server,'/api/manage/telegram/bot/rotate','POST',{botToken:'123456:'+'b'.repeat(35)},f.a.token)).status,200);
  assert.equal(calls[1][0],'rotate');
  assert.equal((await request(server,'/api/manage/telegram/bot/reconcile','POST',{},f.a.token)).status,200);
  assert.equal((await request(server,'/api/manage/telegram/bot','DELETE',{},f.a.token)).status,200);
  const update={update_id:987,message:{message_id:987,chat:{id:333,type:'private'},text:'Синтетический входящий запрос'},organizationId:f.bid};
  assert.equal((await request(server,'/api/telegram/webhook/'+route,'POST',update,'',{'x-telegram-bot-api-secret-token':'wrong'})).status,403);
  assert.equal((await request(server,'/api/telegram/webhook/'+route,'POST',update,'',{'x-telegram-bot-api-secret-token':secret})).status,200);
  assert(f.a.state.conversations['333']);assert.equal(f.b.state.conversations['333'],undefined);assert.equal(f.a.state.conversations['333'].messages.at(-1).text,'Синтетический входящий запрос');assert(f.a.state.jobs.some(job=>job.tenantId==='org_'+'a'.repeat(32)&&job.kind==='notice'&&job.stage==='queued'),'tenant webhook jobs must carry server-resolved organization scope');
  assert.equal((await request(server,'/api/telegram/webhook/'+route,'GET')).status,405);
  assert(!JSON.stringify((await request(server,'/api/manage/telegram/bot','GET',null,f.a.token)).data).includes('123456:'+'a'.repeat(35)));
 }finally{server.emit('close');}
});
