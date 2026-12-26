'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{createServer}=require('./test-server.cjs');
test('booking-change follow-up is ordinary server behavior and needs no MIS or test flag',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-booking-normal-')),file=path.join(dir,'state.json'),secret='test_webhook_secret_1234567890';
 const app=createServer({env:{ADMIN_TOKEN:'setup-token-at-least-24-characters',TELEGRAM_WEBHOOK_SECRET:secret,AI_AUTO_REPLY:'false'},dataFile:file,fetch:async()=>{throw Error('unexpected network');}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});const root='http://127.0.0.1:'+app.address().port;
 const boot=await fetch(root+'/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({login:'boss',name:'Manager',password:'manager-pass',setupToken:'setup-token-at-least-24-characters'})}),auth=await boot.json();assert.equal(boot.status,200);
 const webhook=await fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify({update_id:1,message:{message_id:1,chat:{type:'private',id:42},text:'Отменить запись'}})});assert.equal(webhook.status,200);
 const response=await fetch(root+'/api/manual',{headers:{authorization:'Bearer '+auth.token}}),manual=await response.json();assert.equal(manual.tasks.length,1);assert.equal(manual.tasks[0].patientId,'tg_42');assert.equal(manual.tasks[0].source,SOURCE);
});
const {SOURCE}=require('../src/workflow/booking-change-task');
