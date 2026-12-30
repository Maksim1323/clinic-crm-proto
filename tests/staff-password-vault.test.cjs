'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./telegram-user-test-support.cjs');
test('В Excel сохраняются пароли прежних и новых сотрудников после добавления и перезапуска',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-vault-test-')),file=path.join(dir,'state.json'),admin='setup-token-at-least-24-characters',key='1a'.repeat(32);let app;
 async function start(vaultKey){app=createServer({env:{ADMIN_TOKEN:admin,...(vaultKey?{STAFF_PASSWORD_VAULT_KEY:vaultKey}:{})},dataFile:file});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));}
 async function stop(){await new Promise(r=>app.close(r));}t.after(async()=>{if(app?.listening)await stop();fs.rmSync(dir,{recursive:true,force:true});});
 async function req(url,method='GET',data,token){const r=await fetch('http://127.0.0.1:'+app.address().port+url,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json(),cache:r.headers.get('cache-control')};}
 await start();const boss=(await req('/api/auth/bootstrap','POST',{setupToken:admin,login:'boss',name:'Начальник',password:'boss-password'})).data.token;
 const a=(await req('/api/manage/staff','POST',{name:'А',login:'staff_a',role:'administrator',password:'oldpassA'},boss)).data.user;
 const b=(await req('/api/manage/staff','POST',{name:'Б',login:'staff_b',role:'curator',password:'oldpassB'},boss)).data.user;
 assert.equal((await req('/api/manage/staff-credentials','GET',null,boss)).status,503);await stop();await start(key);
 let exported=await req('/api/manage/staff-credentials','GET',null,boss);assert.equal(exported.status,200);assert.equal(exported.cache,'no-store');assert.equal(exported.data.users.find(x=>x.id===a.id).exportPassword,null);assert.equal(exported.data.users.length,2);
 assert.equal((await req('/api/auth/login','POST',{login:'staff_a',password:'oldpassA'})).status,200,'старый пароль не меняется автоматически');
 assert.equal((await req('/api/manage/staff/'+a.id,'POST',{password:'changed-pass-A'},boss)).status,200);assert.equal((await req('/api/manage/staff/'+b.id,'POST',{password:'changed-pass-B'},boss)).status,200);
 const staffToken=(await req('/api/auth/login','POST',{login:'staff_a',password:'changed-pass-A'})).data.token;assert.equal((await req('/api/manage/staff-credentials','GET',null,staffToken)).status,403);
 exported=(await req('/api/manage/staff-credentials','GET',null,boss)).data.users;assert.equal(exported.find(x=>x.id===a.id).exportPassword,'changed-pass-A');assert.equal(exported.find(x=>x.id===b.id).exportPassword,'changed-pass-B');
 const c=(await req('/api/manage/staff','POST',{name:'В',login:'staff_c',role:'administrator',password:'newpassC'},boss)).data.user;
 exported=(await req('/api/manage/staff-credentials','GET',null,boss)).data.users;assert.equal(exported.length,3);assert.equal(exported.find(x=>x.id===a.id).exportPassword,'changed-pass-A');assert.equal(exported.find(x=>x.id===b.id).exportPassword,'changed-pass-B');assert.equal(exported.find(x=>x.id===c.id).exportPassword,'newpassC');assert(!exported.some(x=>x.role==='manager'));
 const raw=fs.readFileSync(file,'utf8');for(const pw of ['oldpassA','oldpassB','changed-pass-A','changed-pass-B','newpassC'])assert(!raw.includes(pw),'в хранилище нет открытого пароля');assert.equal((await req('/api/manage/staff-credentials/import','POST',{file:'test'},boss)).status,404,'импорт убран');
 await stop();await start(key);exported=(await req('/api/manage/staff-credentials','GET',null,boss)).data.users;assert.equal(exported.find(x=>x.id===a.id).exportPassword,'changed-pass-A');assert.equal(exported.find(x=>x.id===b.id).exportPassword,'changed-pass-B');assert.equal(exported.find(x=>x.id===c.id).exportPassword,'newpassC');
 await stop();await start('2b'.repeat(32));assert.equal((await req('/api/manage/staff-credentials','GET',null,boss)).status,503);assert.equal((await req('/api/manage/staff/'+a.id,'POST',{password:'must-not-change'},boss)).status,503);await stop();await start(key);assert.equal((await req('/api/manage/staff-credentials','GET',null,boss)).data.users.find(x=>x.id===a.id).exportPassword,'changed-pass-A');assert.equal((await req('/api/auth/login','POST',{login:'staff_a',password:'changed-pass-A'})).status,200);
 const audit=(await req('/api/manage/audit','GET',null,boss)).data.items;assert(audit.some(x=>x.action==='staff_credentials_exported'));assert(!JSON.stringify(audit).includes('changed-pass-A'));
});
