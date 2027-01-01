'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{createServer,receiveTelegramMessage}=require('./telegram-user-test-support.cjs');
test('booking-change follow-up is ordinary server behavior and needs no MIS or test flag',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-booking-normal-')),file=path.join(dir,'state.json');
 const app=createServer({env:{ADMIN_TOKEN:'setup-token-at-least-24-characters',AI_AUTO_REPLY:'false'},dataFile:file,fetch:async()=>{throw Error('unexpected network');}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});const root='http://127.0.0.1:'+app.address().port;
 const boot=await fetch(root+'/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({login:'boss',name:'Manager',password:'manager-pass',setupToken:'setup-token-at-least-24-characters'})}),auth=await boot.json();assert.equal(boot.status,200);
 const delivery=await receiveTelegramMessage(root,{peerId:42,messageId:1,text:'Отменить запись'});assert.equal(delivery.status,200);
 const response=await fetch(root+'/api/manual',{headers:{authorization:'Bearer '+auth.token}}),manual=await response.json();assert.equal(manual.tasks.length,1);assert.equal(manual.tasks[0].patientId,'tg_42');assert.equal(manual.tasks[0].source,SOURCE);
});
const {SOURCE}=require('../apps/api/src/workflow/booking-change-task');
