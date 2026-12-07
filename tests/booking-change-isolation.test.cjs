'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{createServer}=require('../src/app');
test('experimental booking tasks reject production settings',()=>{
 for(const config of [{env:{RENDER:'true'},dataFile:'/tmp/unused',fetch:async()=>{}},{env:{DATABASE_URL:'postgresql://example.invalid/production'},fetch:async()=>{}},{env:{},dataFile:'/tmp/unused'}])assert.throws(()=>createServer({...config,testBookingTasks:true}),/booking_tasks_test_requires_sandbox_and_fake_fetch/);
});
test('ordinary startup does not create experimental booking tasks',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-booking-normal-')),file=path.join(dir,'state.json'),secret='test_webhook_secret_1234567890',app=createServer({env:{ADMIN_TOKEN:'setup-token-at-least-24-characters',TELEGRAM_WEBHOOK_SECRET:secret,AI_AUTO_REPLY:'false'},dataFile:file});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});const root='http://127.0.0.1:'+app.address().port;
 const bootstrap=await fetch(root+'/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({login:'boss',name:'Manager',password:'manager-pass',setupToken:'setup-token-at-least-24-characters'})}),auth=await bootstrap.json();assert.equal(bootstrap.status,200);
 const webhook=await fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify({update_id:1,message:{message_id:1,chat:{type:'private',id:42},text:'Отменить запись'}})});assert.equal(webhook.status,200);const r=await fetch(root+'/api/manual',{headers:{authorization:'Bearer '+auth.token}});assert.equal((await r.json()).tasks.length,0);
});
