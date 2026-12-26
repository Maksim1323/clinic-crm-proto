'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./test-server.cjs');

test('CSV расписания доступен только с серверной проверкой ролей; поиск не создаёт запись',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-availability-api-'));
 const key='setup-token-at-least-24-characters',hook='webhook-secret-at-least-24-characters';
 const app=createServer({env:{ADMIN_TOKEN:key,TELEGRAM_WEBHOOK_SECRET:hook,AI_AUTO_REPLY:'false'},dataFile:path.join(dir,'state.json'),fetch:async()=>{throw Error('unexpected network');}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 async function req(url,method='GET',data,token){const response=await fetch(root+url,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,data:await response.json()};}
 const login=await req('/api/auth/bootstrap','POST',{login:'manager',name:'Управляющий',password:'Strongpass123456',setupToken:key});assert.equal(login.status,200);const manager=login.data.token;
 const addedAdmin=await req('/api/manage/staff','POST',{login:'administrator',name:'Администратор',password:'Strongpass123456',role:'administrator'},manager);assert.equal(addedAdmin.status,200);
 const addedCurator=await req('/api/manage/staff','POST',{login:'curator',name:'Куратор',password:'Strongpass123456',role:'curator'},manager);assert.equal(addedCurator.status,200);
 const admin=(await req('/api/auth/login','POST',{login:'administrator',password:'Strongpass123456'})).data.token;
 const curator=(await req('/api/auth/login','POST',{login:'curator',password:'Strongpass123456'})).data.token;
 assert.equal((await req('/api/availability/status')).status,401);
 assert.equal((await req('/api/availability/status','GET',null,manager)).data.source,'none');
 const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
 const csv='doctor,service,clinic,date,start,end,timezone\r\nДоктор Иванов,Чистка зубов,Центр,'+date+',10:00,10:45,Europe/Berlin';
 const imported=await req('/api/manage/availability/import','POST',{csv},manager);assert.equal(imported.status,200);assert.equal(imported.data.rowCount,1);assert.equal(imported.data.source,'manual_csv');
 assert.equal((await req('/api/manage/availability/import','POST',{csv},admin)).status,403);
 assert.equal((await req('/api/manage/availability/import','POST',{csv},curator)).status,403);
 assert.equal((await req('/api/manage/availability/import','POST',{csv})).status,401);
 const status=await req('/api/availability/status','GET',null,curator);assert.equal(status.status,200);assert.equal(status.data.rowCount,1);
 const query={from:date,to:date,doctor:'иванов',service:'чистка',clinic:'центр'};
 for(const token of [manager,admin,curator]){const found=await req('/api/assistant/availability/search','POST',query,token);assert.equal(found.status,200);assert.equal(found.data.status,'ok');assert.equal(found.data.slots.length,1);assert.equal(found.data.slots[0].doctor,'Доктор Иванов');}
 const opened=await req('/api/assistant/command','POST',{text:'Покажи свободные окна'},manager);assert.equal(opened.status,200);assert.equal(opened.data.type,'availability_form');assert.equal(opened.data.schedule.rowCount,1);
 const invalid='doctor,service,clinic,patient,date,start,end,timezone\r\nДоктор Иванов,Чистка,Центр,,2026-12-10,10:00,10:45,Europe/Berlin';
 assert.equal((await req('/api/manage/availability/import','POST',{csv:invalid},manager)).status,400);
 assert.equal((await req('/api/availability/status','GET',null,manager)).data.rowCount,1,'ошибочный импорт оставляет прежнюю выгрузку');
 assert.equal((await req('/api/assistant/availability/search','POST',{from:date,to:'2030-01-01'},admin)).status,400);
 const manual=await req('/api/manual','GET',null,manager);assert.equal(manual.data.patients.length,0);assert.equal(manual.data.tasks.length,0,'поиск не создаёт карточку, задачу или визит');
 const audit=await req('/api/manage/audit','GET',null,manager);assert(audit.data.items.some(item=>item.action==='manual_availability_imported'));
});
