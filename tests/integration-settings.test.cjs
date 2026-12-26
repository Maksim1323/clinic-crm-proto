'use strict';
require('./session-fixture.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createServer}=require('./test-server.cjs');
const integrationSettings=require('../src/workflow/integration-settings');
const {JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');

const key='ab'.repeat(32),setup='integration-settings-setup-token-123456';
const settings={
 ai:{provider:'gemini',autoReplyEnabled:true,geminiApiKey:'synthetic-gemini-secret',geminiModel:'gemini-2.5-flash',gigachatAuthKey:'',gigachatModel:'GigaChat',gigachatScope:'GIGACHAT_API_PERS',openaiApiKey:'',openaiModel:'',openaiBaseUrl:'https://api.openai.com/v1'},
 channels:{
  telegram:{enabled:false,apiId:'',apiHash:'',session:''},
  vk:{enabled:true,groupId:'12345',accessToken:'synthetic-vk-access-token',callbackSecret:'synthetic-vk-callback-secret',confirmationToken:'synthetic-vk-confirmation',apiVersion:'5.199'},
  gmail:{enabled:false,address:'',clientId:'',clientSecret:'',refreshToken:''},
  mailru:{enabled:false,address:'',appPassword:''},
  whatsapp:{enabled:false,accessToken:'',phoneNumberId:'',verifyToken:'',appSecret:'',apiVersion:'v23.0'}
 },clearSecrets:[]
};
function jsonResponse(data){return {ok:true,status:200,json:async()=>data};}
async function launch(t,{withKey=true,envOverrides={}}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-integration-settings-')),dataFile=path.join(dir,'state.json'),calls=[];
 const env={ADMIN_TOKEN:setup,...(withKey?{INTEGRATION_SECRETS_KEY:key}:{}),...envOverrides};
 const app=createServer({env,dataFile,fetch:async url=>{calls.push(String(url));throw Error('unexpected network request');}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,token=await require('./session-fixture.cjs').session(root,setup);
 async function request(url,method='GET',body,tokenValue=token){const response=await fetch(root+url,{method,headers:{Authorization:'Bearer '+tokenValue,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});let data;try{data=await response.json();}catch(_){data=await response.text();}return {status:response.status,data};}
 return {app,root,request,calls,dataFile:()=>dataFile,token};
}

test('integration secrets are encrypted at rest, write-only, and manager changes apply without Render env credentials',async t=>{
 const x=await launch(t),initial=await x.request('/api/manage/integrations');assert.equal(initial.status,200);assert.equal(initial.data.current.encryptionReady,true);assert.equal(initial.data.current.version,0);assert.equal(initial.data.current.ai.geminiApiKeyConfigured,false);
 assert.equal(Object.hasOwn(initial.data.current.ai,'geminiApiKey'),false);
 const saved=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings,confirmExternalConnections:true,confirmAutoReply:true});assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.equal(saved.data.current.version,1);assert.equal(saved.data.current.source,'crm');assert.equal(saved.data.current.ai.geminiApiKeyConfigured,true);assert.equal(Object.hasOwn(saved.data.current.ai,'geminiApiKey'),false);
 assert.equal(saved.data.current.channels.vk.hasSecrets.accessToken,true);
 const status=await x.request('/api/channels');assert.equal(status.status,200);const vk=status.data.items.find(item=>item.id==='vk');assert.equal(vk.configured,true);assert.equal(vk.enabled,true);assert.equal(status.data.aiAutoReplyEnabled,true);
 assert.doesNotMatch(JSON.stringify(saved.data),/synthetic-gemini-secret|synthetic-vk-access-token|synthetic-vk-callback-secret/);
 const persisted=fs.readFileSync(x.dataFile(),'utf8');assert.doesNotMatch(persisted,/synthetic-gemini-secret|synthetic-vk-access-token|synthetic-vk-callback-secret/);const state=JSON.parse(persisted);assert.equal(state.integrationSettingsCipher.v,1);assert.ok(state.integrationSettingsCipher.data);
 const reread=await x.request('/api/manage/integrations');assert.equal(reread.status,200);assert.equal(reread.data.current.ai.geminiApiKeyConfigured,true);assert.equal(x.calls.length,0,'saving/enabling VK does not issue an outbound API call');
 const stale=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings,confirmExternalConnections:true});assert.equal(stale.status,409);
});

test('encrypted integration settings survive an application restart and still return only presence flags',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-integration-restart-')),dataFile=path.join(dir,'state.json'),env={ADMIN_TOKEN:setup,INTEGRATION_SECRETS_KEY:key},apps=[];
 t.after(async()=>{for(const app of apps)if(app.listening)await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 async function launchApp(){const app=createServer({env,dataFile,fetch:async()=>{throw Error('unexpected network request');}});apps.push(app);await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));return app;}
 async function request(app,url,method='GET',body,token){const response=await fetch('http://127.0.0.1:'+app.address().port+url,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,data:await response.json()};}
 let app=await launchApp(),root='http://127.0.0.1:'+app.address().port,boot=await request(app,'/api/auth/bootstrap','POST',{setupToken:setup,login:'persistent-manager',name:'Тестовый управляющий',password:'Fixture-password-123456'});assert.equal(boot.status,200);const payload={expectedVersion:0,settings,confirmExternalConnections:true,confirmAutoReply:true},saved=await request(app,'/api/manage/integrations','PUT',payload,boot.data.token);assert.equal(saved.status,200);await new Promise(resolve=>app.close(resolve));
 app=await launchApp();root='http://127.0.0.1:'+app.address().port;const login=await request(app,'/api/auth/login','POST',{login:'persistent-manager',password:'Fixture-password-123456'});assert.equal(login.status,200);const reloaded=await request(app,'/api/manage/integrations','GET',undefined,login.data.token);assert.equal(reloaded.status,200);assert.equal(reloaded.data.current.version,1);assert.equal(reloaded.data.current.source,'crm');assert.equal(reloaded.data.current.ai.geminiApiKeyConfigured,true);assert.equal(Object.hasOwn(reloaded.data.current.ai,'geminiApiKey'),false);assert.doesNotMatch(JSON.stringify(reloaded.data),/synthetic-gemini-secret|synthetic-vk-access-token/);
});

test('integration settings API is manager-only and requires explicit confirmations before activation',async t=>{
 const x=await launch(t),manager=await x.request('/api/manage/integrations');assert.equal(manager.status,200);
 const created=await x.request('/api/manage/staff','POST',{login:'integration-admin',name:'Администратор',password:'Strong-password-12345',role:'administrator'});assert.equal(created.status,200);
 const login=await fetch(x.root+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({login:'integration-admin',password:'Strong-password-12345'})}),logged=await login.json();assert.equal(login.status,200);
 assert.equal((await x.request('/api/manage/integrations','GET',undefined,logged.token)).status,403);
 const disabled={...settings,ai:{...settings.ai,autoReplyEnabled:false}},cannotDisable=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings:disabled,confirmExternalConnections:true,confirmAutoReply:true});assert.equal(cannotDisable.status,400);assert.match(cannotDisable.data.error,/всегда включён/);
 const noConfirm=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings,confirmExternalConnections:false,confirmAutoReply:false});assert.equal(noConfirm.status,400);assert.match(noConfirm.data.error,/подтвердите запуск подключения/);
 const enabled={...settings,ai:{...settings.ai,autoReplyEnabled:true}};
 const noAutoConfirm=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings:enabled,confirmExternalConnections:true,confirmAutoReply:false});assert.equal(noAutoConfirm.status,400);assert.match(noAutoConfirm.data.error,/автоматически отправлять/);
 const saved=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings:enabled,confirmExternalConnections:true,confirmAutoReply:true});assert.equal(saved.status,200,JSON.stringify(saved.data));assert.equal(saved.data.current.ai.autoReplyEnabled,true);
});

test('missing encryption key prevents storing credentials but does not expose them',async t=>{
 const x=await launch(t,{withKey:false}),loaded=await x.request('/api/manage/integrations');assert.equal(loaded.status,200);assert.equal(loaded.data.current.encryptionReady,false);
 const result=await x.request('/api/manage/integrations','PUT',{expectedVersion:0,settings});assert.equal(result.status,503);assert.match(result.data.error,/INTEGRATION_SECRETS_KEY/);assert.equal(x.calls.length,0);
});

test('restore-drill marker disables legacy integrations while auto-reply policy stays on without AI/channel config',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-integration-drill-')),dataFile=path.join(dir,'state.json'),calls=[],env={ADMIN_TOKEN:setup,INTEGRATION_SECRETS_KEY:key,TELEGRAM_API_ID:'123456',TELEGRAM_API_HASH:'a'.repeat(32),TELEGRAM_SESSION:'1'+'b'.repeat(64),GEMINI_API_KEY:'synthetic-legacy-ai-key',AI_AUTO_REPLY:'true'};
 fs.writeFileSync(dataFile,JSON.stringify({updates:[],conversations:{},sends:{},jobs:[],integrationsDisabledForRestoreDrill:true}));const app=createServer({env,dataFile,fetch:async url=>{calls.push(String(url));throw Error('unexpected network request');}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,boot=await fetch(root+'/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({setupToken:setup,login:'drill-manager',name:'Тестовый управляющий',password:'Fixture-password-123456'})}),auth=await boot.json();assert.equal(boot.status,200);
 const channels=await fetch(root+'/api/channels',{headers:{Authorization:'Bearer '+auth.token}}),status=await channels.json();assert.equal(channels.status,200);assert.equal(status.aiAutoReplyEnabled,true);assert.equal(status.items.some(item=>item.configured||item.enabled),false);
 const integrations=await fetch(root+'/api/manage/integrations',{headers:{Authorization:'Bearer '+auth.token}}),data=await integrations.json();assert.equal(integrations.status,200);assert.equal(data.current.source,'restore-drill');assert.equal(data.current.ai.geminiApiKeyConfigured,false);assert.equal(calls.length,0);
});

test('manager integration screen shows one provider key and preserves other providers on selection change',async t=>{
 const x=await launch(t,{envOverrides:{AI_PROVIDER:'gemini',AI_AUTO_REPLY:'false',GEMINI_API_KEY:'synthetic-existing-gemini-secret',GEMINI_MODEL:'gemini-2.5-flash',GIGACHAT_AUTH_KEY:'synthetic-existing-giga-secret',GIGACHAT_MODEL:'GigaChat-v3',GIGACHAT_SCOPE:'GIGACHAT_API_B2B',OPENAI_API_KEY:'synthetic-existing-openai-secret',OPENAI_MODEL:'gpt-4o-mini',OPENAI_BASE_URL:'https://api.openai.com/v1'}}),resources=new (class extends ResourceLoader{fetch(url,options){return url.startsWith(x.root+'/')?super.fetch(url,options):null;}})(),errors=[],consoleView=new VirtualConsole();consoleView.on('jsdomError',error=>errors.push(error.message));
 const dom=await JSDOM.fromURL(x.root+'/',{resources,runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:consoleView,beforeParse(window){window.fetch=(url,options)=>fetch(new URL(url,x.root),options);}});t.after(()=>dom.window.close());
 const w=dom.window,d=w.document;await new Promise(resolve=>w.addEventListener('load',resolve));
 d.getElementById('crm-login-username').value='fixture-manager';d.getElementById('crm-login-password').value='Fixture-password-123456';await w.tgLogin();
 assert.notEqual(d.getElementById('crm-integrations-btn').style.display,'none');await w.crmOpenIntegrations();assert.equal(d.getElementById('integration-error').textContent,'');assert.equal(d.getElementById('integration-ai-auto'),null,'auto-reply has no enable/disable switch');assert.ok(d.getElementById('integration-confirm-ai'),'the sending acknowledgement is not a setting toggle');
 const keyInput=d.getElementById('integration-ai-key'),modelInput=d.getElementById('integration-ai-model'),provider=d.getElementById('integration-ai-provider'),choose=value=>{provider.value=value;provider.dispatchEvent(new w.Event('change',{bubbles:true}));};
 assert.equal(d.getElementById('integration-gemini-key'),null);assert.equal(d.getElementById('integration-giga-key'),null);assert.equal(d.getElementById('integration-openai-key'),null);
 assert.equal(d.getElementById('integration-ai-key-label').textContent,'Gemini API key');assert.equal(keyInput.value,'');assert.match(d.getElementById('integration-ai-key-hint').textContent,/Сохранено/);assert.match(d.getElementById('integration-ai-requirements').textContent,/Для Gemini/);assert.equal(d.getElementById('integration-ai-scope-field').hidden,true);assert.equal(d.getElementById('integration-ai-base-url-field').hidden,true);
 keyInput.value='synthetic-new-gemini-key';keyInput.dispatchEvent(new w.Event('input',{bubbles:true}));
 choose('gigachat');assert.equal(d.getElementById('integration-ai-key-label').textContent,'GigaChat Auth key');assert.equal(keyInput.value,'');assert.equal(modelInput.value,'GigaChat-v3');assert.equal(d.getElementById('integration-giga-scope').value,'GIGACHAT_API_B2B');assert.match(d.getElementById('integration-ai-requirements').textContent,/область доступа/);assert.equal(d.getElementById('integration-ai-scope-field').hidden,false);assert.equal(d.getElementById('integration-ai-base-url-field').hidden,true);modelInput.value='GigaChat-custom';keyInput.value='synthetic-new-gigachat-key';keyInput.dispatchEvent(new w.Event('input',{bubbles:true}));
 choose('openai');assert.equal(d.getElementById('integration-ai-key-label').textContent,'API key');assert.equal(d.getElementById('integration-ai-model-label').textContent,'Модель OpenAI-compatible');assert.match(d.getElementById('integration-ai-requirements').textContent,/HTTPS-адрес/);assert.equal(keyInput.value,'');assert.equal(modelInput.value,'gpt-4o-mini');assert.equal(d.getElementById('integration-ai-scope-field').hidden,true);assert.equal(d.getElementById('integration-ai-base-url-field').hidden,false);assert.equal(d.getElementById('integration-openai-url').value,'https://api.openai.com/v1');
 choose('gigachat');assert.equal(keyInput.value,'synthetic-new-gigachat-key');assert.equal(modelInput.value,'GigaChat-custom');choose('openai');assert.equal(keyInput.value,'');choose('gemini');assert.equal(keyInput.value,'synthetic-new-gemini-key');assert.equal(modelInput.value,'gemini-2.5-flash');
 await w.crmSaveIntegrations();assert.match(d.getElementById('integration-key-status').textContent,/Секреты хранятся в зашифрованном виде в CRM/);assert.deepEqual(errors,[]);assert.equal(x.calls.length,0);
 const current=await w.crmApi('/api/manage/integrations');assert.equal(current.current.ai.geminiApiKeyConfigured,true);assert.equal(current.current.ai.gigachatAuthKeyConfigured,true);assert.equal(current.current.ai.openaiApiKeyConfigured,true);assert.equal(current.current.ai.gigachatModel,'GigaChat-custom');assert.equal(current.current.ai.geminiModel,'gemini-2.5-flash');assert.equal(current.current.ai.openaiModel,'gpt-4o-mini');
 const persisted=JSON.parse(fs.readFileSync(x.dataFile(),'utf8')),decrypted=integrationSettings.decrypt(persisted.integrationSettingsCipher,integrationSettings.keyFromEnv(key));assert.equal(decrypted.ai.geminiApiKey,'synthetic-new-gemini-key');assert.equal(decrypted.ai.gigachatAuthKey,'synthetic-new-gigachat-key');assert.equal(decrypted.ai.openaiApiKey,'synthetic-existing-openai-secret');assert.doesNotMatch(JSON.stringify(current),/synthetic-(?:new|existing)-(?:gemini|giga|openai)(?:-key|-secret)/);
 choose('openai');assert.equal(keyInput.value,'');assert.match(d.getElementById('integration-ai-key-hint').textContent,/Сохранено/);choose('gemini');assert.equal(keyInput.value,'');assert.match(d.getElementById('integration-ai-key-hint').textContent,/Сохранено/);
 assert.doesNotMatch(d.getElementById('crm-integrations-modal').textContent,/synthetic-existing-(?:gemini|giga|openai)-secret/);w.crmCloseIntegrations();assert.equal(modelInput.value,'');
});

test('integration settings encryption authenticates the payload and preserves blank-field semantics',()=>{
 const keyBuffer=integrationSettings.keyFromEnv(key),current=integrationSettings.fromEnvironment({aiProvider:'gemini',autoEnabled:false,geminiModel:'gemini-2.5-flash'}),config=require('../src/config').readConfig({AI_AUTO_REPLY:'false'});
 assert.equal(config.autoEnabled,true);assert.equal(integrationSettings.blank().ai.autoReplyEnabled,true);assert.equal(current.ai.autoReplyEnabled,true,'legacy environment false is ignored');
 const legacy={...current,ai:{...current.ai,autoReplyEnabled:false}},legacyEnvelope=integrationSettings.encrypt(legacy,keyBuffer);
 assert.equal(integrationSettings.decrypt(legacyEnvelope,keyBuffer).ai.autoReplyEnabled,true,'legacy encrypted false is normalized on read');assert.equal(integrationSettings.publicSettings(legacy,{encryptionReady:true,source:'crm'}).ai.autoReplyEnabled,true);assert.equal(integrationSettings.toRuntimeConfig(legacy).autoEnabled,true);
 const rejected=integrationSettings.mergeInput(current,{ai:{...current.ai,autoReplyEnabled:false},channels:current.channels,clearSecrets:[]});assert.match(rejected.errors.join(' '),/всегда включён/);
 const envelope=integrationSettings.encrypt({...current,ai:{...current.ai,geminiApiKey:'private-value'}},keyBuffer);assert.doesNotMatch(JSON.stringify(envelope),/private-value/);assert.equal(integrationSettings.decrypt(envelope,keyBuffer).ai.geminiApiKey,'private-value');assert.throws(()=>integrationSettings.decrypt(envelope,integrationSettings.keyFromEnv('cd'.repeat(32))),/integration_settings_invalid/);
 const merged=integrationSettings.mergeInput({...current,ai:{...current.ai,geminiApiKey:'keep-me'}},{ai:{...current.ai,geminiApiKey:''},channels:current.channels,clearSecrets:[]});assert.equal(merged.errors.length,0);assert.equal(merged.settings.ai.geminiApiKey,'keep-me');
 const cleared=integrationSettings.mergeInput({...current,ai:{...current.ai,geminiApiKey:'keep-me'}},{ai:{...current.ai,geminiApiKey:''},channels:current.channels,clearSecrets:['ai.geminiApiKey']});assert.equal(cleared.errors.length,0);assert.equal(cleared.settings.ai.geminiApiKey,'');
});
