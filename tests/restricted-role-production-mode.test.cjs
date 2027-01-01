'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const identity=require('../apps/api/src/workflow/identity'),{createServer}=require('../apps/api/src/app');
const env={CRM_STAFF_ACCESS_MODE:'restricted',CRM_STAFF_PASSWORD_MODE:'hash-only',AI_AUTO_REPLY:'false'};
async function fixture(){
 const state={updates:[],conversations:{},sends:{},jobs:[]};
 const managerSecret=await identity.passwordHash('manager-password');const manager=identity.bootstrap(state,{name:'Управляющий',login:'boss'},managerSecret).user;
 const operatorSecret=await identity.passwordHash('operator-password');const operator=identity.create(state,{name:'Оператор',login:'operator',role:'operator',secret:operatorSecret},state.staffUsers[manager.id],{allowOperator:true}).user;
 const task='t_'+'a'.repeat(32);
 state.manualTasks={[task]:{id:task,title:'Синтетическая задача оператора',assigneeUserId:operator.id,due:'без срока',dueAt:null,done:false,version:1}};
 state.conversations['42']={id:'42',name:'Синтетический диалог',mode:'waiting',assigneeUserId:operator.id,patient:{name:'PRIVATE_PATIENT',phone:'PRIVATE_PHONE'},patientExtra:{plan:'PRIVATE_PLAN'},messages:[{id:'m1',direction:'in',text:'Синтетическое сообщение',at:'2026-11-01T12:00:00Z'}]};
 return {state,manager,operator};
}
async function request(root,url,method='GET',data,token){const response=await fetch(root+url,{method,headers:{...(data?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})},...(data?{body:JSON.stringify(data)}:{})});return [response.status,await response.json()];}

test('ordinary server configuration enables restricted staff UI and hash-only passwords without test flags',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-role-production-config-')),file=path.join(dir,'state.json'),{state,operator}=await fixture();fs.writeFileSync(file,JSON.stringify(state));
 const app=createServer({env,dataFile:file,fetch:async()=>{throw Error('network_not_used_in_this_test');}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 const [,managerLogin]=await request(root,'/api/auth/login','POST',{login:'boss',password:'manager-password'});assert(managerLogin.token);const [,operatorLogin]=await request(root,'/api/auth/login','POST',{login:'operator',password:'operator-password'});assert(operatorLogin.token);
 const [,manager]=await request(root,'/api/auth/me','GET',null,managerLogin.token);assert.equal(manager.restrictedMode,true);assert.equal(manager.role,'manager');assert(!JSON.stringify(manager).includes('PRIVATE_'));
 const [,staff]=await request(root,'/api/manage/staff','GET',null,managerLogin.token);assert.equal(staff.hashOnlyPasswords,true);assert.equal(staff.vaultReady,true);assert(staff.users.some(user=>user.id===operator.id&&user.role==='operator'));
 const [,credentials]=await request(root,'/api/manage/staff-credentials','GET',null,managerLogin.token);assert.equal(credentials.hashOnlyPasswords,true);assert(credentials.users.every(user=>user.exportPassword===null));
 const [overviewStatus,overview]=await request(root,'/api/manage/overview','GET',null,managerLogin.token);assert.equal(overviewStatus,200);assert(Object.values(overview.metrics).every(value=>value===null));
 const [financeStatus,finance]=await request(root,'/api/manage/finance?period=2026-11','GET',null,managerLogin.token);assert.equal(financeStatus,200);assert.equal(finance.values,null);assert.equal(finance.source,'manual_aggregate');
 assert.equal((await request(root,'/api/manage/ai-settings','GET',null,managerLogin.token))[0],200);
 for(const url of ['/api/manual','/api/telegram/conversations','/api/patients/search?q=PRIVATE'])assert.equal((await request(root,url,'GET',null,managerLogin.token))[0],403,url);
 const [chatStatus,chat]=await request(root,'/api/telegram/conversations/42','GET',null,operatorLogin.token);assert.equal(chatStatus,200);assert.equal(chat.messages[0].text,'Синтетическое сообщение');for(const value of ['PRIVATE_PATIENT','PRIVATE_PHONE','PRIVATE_PLAN'])assert(!JSON.stringify(chat).includes(value));
 const [,tasks]=await request(root,'/api/operator/tasks','GET',null,operatorLogin.token);assert.deepEqual(tasks.items.map(item=>item.id),['t_'+'a'.repeat(32)]);
 assert.equal((await request(root,'/api/manage/overview','GET',null,operatorLogin.token))[0],403);assert.equal((await request(root,'/api/manual','GET',null,operatorLogin.token))[0],403);
 const [createdStatus,created]=await request(root,'/api/manage/staff','POST',{login:'new_operator',name:'Новый оператор',password:'new-operator-password',role:'operator'},managerLogin.token);assert.equal(createdStatus,200);assert.equal(created.user.role,'operator');
 assert.equal((await request(root,'/api/manage/staff/'+created.user.id,'POST',{password:'reset-operator-password'},managerLogin.token))[0],200);assert.equal((await request(root,'/api/auth/login','POST',{login:'new_operator',password:'reset-operator-password'}))[0],200);
 const persisted=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(persisted.staffPasswordVault,undefined,'hash-only mode did not create a reversible password vault');for(const secret of ['manager-password','operator-password','new-operator-password','reset-operator-password'])assert(!JSON.stringify(persisted).includes(secret));
});

test('production restricted mode refuses an unsafe rollout using a read-only readiness check',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-role-production-preflight-')),file=path.join(dir,'state.json'),{state,manager}=await fixture();const task='t_'+'b'.repeat(32);state.manualTasks={...(state.manualTasks||{}),[task]:{id:task,title:'PRIVATE_TASK',assigneeUserId:manager.id,done:false,version:1}};fs.writeFileSync(file,JSON.stringify(state));const before=fs.readFileSync(file,'utf8');
 const app=createServer({env,dataFile:file,fetch:async()=>{throw Error('network_not_used_in_this_test');}});t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});await assert.rejects(app.ready,/restricted_staff_mode_preflight_failed/);assert.equal(fs.readFileSync(file,'utf8'),before,'preflight must not rewrite or migrate the state file');
});

test('empty ordinary restricted installation can bootstrap its first manager',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-role-empty-install-')),file=path.join(dir,'state.json'),setupToken='setup-token-at-least-24-characters';const app=createServer({env:{...env,ADMIN_TOKEN:setupToken},dataFile:file,fetch:async()=>{throw Error('network_not_used_in_this_test');}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const [status,result]=await request('http://127.0.0.1:'+app.address().port,'/api/auth/bootstrap','POST',{login:'firstboss',name:'Первый управляющий',password:'first-manager-password',setupToken});assert.equal(status,200);assert.equal(result.user.role,'manager');assert.equal(result.user.restrictedMode,true);
});

test('restricted role mode requires hash-only password storage',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-role-mode-config-'));try{assert.throws(()=>createServer({env:{CRM_STAFF_ACCESS_MODE:'restricted'},dataFile:path.join(dir,'state.json')}),/restricted_staff_access_requires_hash_only_passwords/);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
