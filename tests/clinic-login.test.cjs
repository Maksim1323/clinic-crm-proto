'use strict';
// No listening server or database: requests are dispatched to the handler and
// state is synthetic. This does not demonstrate multi-clinic isolation.
const {test}=require('node:test'),assert=require('node:assert/strict'),{Readable}=require('node:stream'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const identity=require('../apps/api/src/workflow/identity'),clinic=require('../apps/api/src/workflow/clinic-login'),{createServer}=require('./telegram-user-test-support.cjs');
test('legacy clinic name is checked when provided and supports old API clients',()=>{
 assert.equal(clinic.clinicName({}),'Клиника');assert(clinic.matchesLegacy('  КЛИНИКА  ','Клиника'));assert(!clinic.matchesLegacy('Другая','Клиника'));assert(!clinic.matchesLegacy('', 'Клиника'));assert(!clinic.matchesLegacy(null,'Клиника'));assert(clinic.matchesLegacy(undefined,'Клиника'));assert.throws(()=>clinic.clinicName({CRM_CLINIC_NAME:'\n'}),/invalid_clinic_name/);
});
function request(server,url,method,data){
 const req=Readable.from(data?[Buffer.from(JSON.stringify(data))]:[]);req.method=method;req.url=url;req.headers={};req.socket={remoteAddress:'unit'};
 return new Promise((resolve,reject)=>{const res={status:0,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(status){this.status=status;},end(body){try{resolve({status:this.status,data:JSON.parse(body)});}catch(e){reject(e);}}};Promise.resolve(server.listeners('request')[0](req,res)).catch(reject);});
}
test('legacy API checks a supplied clinic name without changing existing sessions',async()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[]},secret=await identity.passwordHash('example-password');identity.bootstrap(state,{login:'manager',name:'Test'},secret);
 const store={ready:Promise.resolve(),kind:'unit',async transact(fn){const next=structuredClone(state),result=fn(next);Object.assign(state,next);return result;},async close(){}};
 const server=createServer({testStore:store,env:{CRM_CLINIC_NAME:'Север'}});try{
 const status=await request(server,'/api/auth/status','GET');assert.equal(status.data.legacyClinicName,'Север');
 const wrong=await request(server,'/api/auth/login','POST',{clinicName:'Другая',login:'manager',password:'example-password'});assert.equal(wrong.status,401);assert(!wrong.data.token);
 const valid=await request(server,'/api/auth/login','POST',{clinicName:'  СЕВЕР ',login:'manager',password:'example-password'});assert.equal(valid.status,200);assert(valid.data.token);
 const compatibility=await request(server,'/api/auth/login','POST',{login:'manager',password:'example-password'});assert.equal(compatibility.status,200,'legacy API compatibility remains explicit');
 }finally{server.emit('close');}
});
test('login UI shows clinic field, requires it and sends it to server',async()=>{
 const html=fs.readFileSync(path.join(__dirname,'../apps/web/index.html'),'utf8'),config=fs.readFileSync(path.join(__dirname,'../apps/web/js/config.js'),'utf8'),script=fs.readFileSync(path.join(__dirname,'../apps/web/js/telegram.js'),'utf8'),dom=new JSDOM(html,{url:'https://crm.invalid/',runScripts:'outside-only'}),w=dom.window,d=w.document,requests=[];
 w.crmUiState={clear(){}};w.crmClearManual=()=>{};w.fetch=async(url,options)=>{requests.push({url,options});return {ok:true,status:200,json:async()=>url==='/api/auth/status'?{configured:true,legacyClinicName:'Север'}:{error:'Неверная клиника, логин или пароль.'},...(url==='/api/auth/login'?{ok:false,status:401}:{})};};
 try{
  w.eval(config);w.eval(script);await new Promise(resolve=>setTimeout(resolve,0));assert.equal(d.getElementById('legacy-clinic-wrap').style.display,'');assert.equal(d.getElementById('crm-login-clinic').value,'Север');
  d.getElementById('crm-login-clinic').value='';d.getElementById('crm-login-username').value='manager';d.getElementById('crm-login-password').value='example-password';await w.tgLogin();assert.match(d.getElementById('crm-login-error').textContent,/клиники/i);assert(!requests.some(x=>x.url==='/api/auth/login'));
  d.getElementById('crm-login-clinic').value='Север';d.getElementById('crm-login-password').value='example-password';await w.tgLogin();const call=requests.find(x=>x.url==='/api/auth/login');assert.equal(JSON.parse(call.options.body).clinicName,'Север');assert.equal(d.getElementById('crm-login-password').value,'');await new Promise(resolve=>setTimeout(resolve,60));
 }finally{dom.window.close();}
});
test('tenant login UI requires the clinic without preselecting one',async()=>{
 const html=fs.readFileSync(path.join(__dirname,'../apps/web/index.html'),'utf8'),config=fs.readFileSync(path.join(__dirname,'../apps/web/js/config.js'),'utf8'),script=fs.readFileSync(path.join(__dirname,'../apps/web/js/telegram.js'),'utf8'),dom=new JSDOM(html,{url:'https://crm.invalid/',runScripts:'outside-only'}),w=dom.window,d=w.document,requests=[];
 w.crmUiState={clear(){}};w.crmClearManual=()=>{};w.fetch=async(url,options)=>{requests.push({url,options});return {ok:url!=='/api/auth/login',status:url==='/api/auth/login'?401:200,json:async()=>url==='/api/auth/status'?{configured:true,clinicNameRequired:true}:{error:'Неверный вход'}};};
 try{w.eval(config);w.eval(script);await new Promise(resolve=>setTimeout(resolve,0));assert.equal(d.getElementById('legacy-clinic-wrap').style.display,'');assert.equal(d.getElementById('crm-login-clinic').value,'');
 d.getElementById('crm-login-username').value='manager';d.getElementById('crm-login-password').value='example-password';await w.tgLogin();assert.match(d.getElementById('crm-login-error').textContent,/клиники/i);
 d.getElementById('crm-login-clinic').value='Север';d.getElementById('crm-login-password').value='example-password';await w.tgLogin();assert.equal(JSON.parse(requests.find(x=>x.url==='/api/auth/login').options.body).clinicName,'Север');await new Promise(resolve=>setTimeout(resolve,60));
 }finally{dom.window.close();}
});
test('tenant registration UI sends clinic and first-manager credentials only when server advertises signup',async()=>{
 const html=fs.readFileSync(path.join(__dirname,'../apps/web/index.html'),'utf8'),config=fs.readFileSync(path.join(__dirname,'../apps/web/js/config.js'),'utf8'),script=fs.readFileSync(path.join(__dirname,'../apps/web/js/telegram.js'),'utf8'),dom=new JSDOM(html,{url:'https://crm.invalid/',runScripts:'outside-only'}),w=dom.window,d=w.document,requests=[];
 w.crmUiState={clear(){}};w.crmClearManual=()=>{};w.fetch=async(url,options)=>{requests.push({url,options});if(url==='/api/auth/status')return {ok:true,status:200,json:async()=>({configured:true,clinicNameRequired:true,registrationAvailable:true})};return {ok:false,status:409,json:async()=>({error:'Такой логин уже занят.'})};};
 try{w.eval(config);w.eval(script);await new Promise(resolve=>setTimeout(resolve,0));assert.equal(d.getElementById('crm-register-toggle').hidden,false);w.crmToggleRegistration();assert.equal(d.getElementById('tg-login-title').textContent,'Регистрация клиники');assert.notEqual(d.getElementById('registration-clinic-wrap').style.display,'none');assert.notEqual(d.getElementById('bootstrap-name-wrap').style.display,'none');
 d.getElementById('crm-register-clinic').value='Новая клиника';d.getElementById('crm-login-name').value='Первый управляющий';d.getElementById('crm-login-username').value='first_manager';d.getElementById('crm-login-password').value='strong-password';await w.tgLogin();const call=requests.find(x=>x.url==='/api/auth/register');assert(call);assert.deepEqual(JSON.parse(call.options.body),{login:'first_manager',password:'strong-password',name:'Первый управляющий',organizationName:'Новая клиника'});assert(!requests.some(x=>x.url==='/api/auth/login'));assert.equal(d.getElementById('crm-login-password').value,'');assert.match(d.getElementById('crm-login-error').textContent,/логин уже занят/i);for(let i=0;i<100&&requests.filter(x=>x.url==='/api/auth/status').length<2;i++)await new Promise(resolve=>setTimeout(resolve,1));await new Promise(resolve=>setTimeout(resolve,0));
 }finally{dom.window.close();}
});
