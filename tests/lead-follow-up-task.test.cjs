'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./test-server.cjs');
const {shouldCreateLeadFollowUp,ensureLeadFollowUpTask,SOURCE,SLA_MS}=require('../src/workflow/lead-follow-up-task');
const {bookingQuestion,trigger}=require('../src/workflow/triage');
const {SOURCE:BOOKING_SOURCE}=require('../src/workflow/booking-change-task');

test('только первое обращение о записи/цене подходит для follow-up; существующая запись передаётся сотруднику',()=>{
 assert.equal(shouldCreateLeadFollowUp(true,'Хочу записаться на чистку'),true);
 assert.equal(shouldCreateLeadFollowUp(true,'Сколько стоит имплантация?'),true);
 assert.equal(shouldCreateLeadFollowUp(false,'Хочу записаться на чистку'),false,'последующее сообщение не считается новым обращением');
 assert.equal(shouldCreateLeadFollowUp(true,'Перенесите мою запись на завтра'),false);
 assert.equal(shouldCreateLeadFollowUp(true,'У меня есть запись, хочу уточнить время'),false);
 assert.equal(shouldCreateLeadFollowUp(true,'Хочу записаться, позовите администратора'),false,'запрос сотрудника сохраняет приоритет своей причины передачи');
 assert.equal(shouldCreateLeadFollowUp(true,'Сколько стоит лечение? У меня жалоба на прошлый визит'),false,'жалоба не маскируется общей задачей нового обращения');
 assert.equal(shouldCreateLeadFollowUp(true,'Хочу записаться, болит зуб'),false,'медицинский триаж имеет приоритет над обычным follow-up');
 assert.equal(shouldCreateLeadFollowUp(true,'Я уже записалась на завтра'),false);
 assert.equal(shouldCreateLeadFollowUp(true,'Здравствуйте'),false);
 assert.equal(shouldCreateLeadFollowUp(true,'Сильная боль, не могу дышать; хочу записаться'),false,'экстренный случай не получает обычный SLA');
 assert.equal(bookingQuestion('Хочу записаться на чистку'),false);
 assert.equal(bookingQuestion('Отмените мою запись'),true);
 assert.match(trigger('У меня есть запись на завтра'),/существующей записи/);
});

test('задача создаётся идемпотентно, назначается активному сотруднику и не содержит действия записи',()=>{
 const staffId='u_'+'a'.repeat(32),state={conversations:{'42':{id:'42',messages:[]}},staffUsers:{[staffId]:{id:staffId,name:'Администратор',role:'administrator',active:true}},manualTasks:{}};
 const now=Date.parse('2026-12-09T12:00:00.000Z');
 const result=ensureLeadFollowUpTask(state,state.conversations['42'],{assigneeUserId:staffId,now});
 assert.equal(result.created,true);assert.equal(result.dueAt,new Date(now+SLA_MS).toISOString());
 const task=state.manualTasks[result.id];assert.equal(task.patientId,'tg_42');assert.equal(task.source,SOURCE);assert.equal(task.assigneeUserId,staffId);assert.equal(task.dueAt,result.dueAt);assert.equal(task.done,false);
 assert.equal(Object.hasOwn(task,'appointmentId'),false);assert.equal(Object.hasOwn(state,'appointments'),false);
 const repeated=ensureLeadFollowUpTask(state,state.conversations['42'],{assigneeUserId:staffId,now:now+1000});assert.equal(repeated.created,false);assert.equal(repeated.id,result.id);assert.equal(Object.keys(state.manualTasks).length,1);
});

test('новое Telegram-обращение создаёт только внутреннюю задачу без ответа пациенту или записи',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-lead-followup-'));
 const key='setup-token-at-least-24-characters',hook='webhook-secret-at-least-24-characters';let telegramSends=0;
 const app=createServer({env:{ADMIN_TOKEN:key,TELEGRAM_WEBHOOK_SECRET:hook,AI_AUTO_REPLY:'false'},dataFile:path.join(dir,'state.json'),fetch:async url=>{if(String(url).includes('sendMessage'))telegramSends++;throw Error('unexpected network');}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 async function req(url,method='GET',data,token){const response=await fetch(root+url,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,data:await response.json()};}
 const auth=await req('/api/auth/bootstrap','POST',{login:'manager',name:'Управляющий',password:'Strongpass123456',setupToken:key});assert.equal(auth.status,200);
 async function inbound(updateId,chatId,text){const response=await fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':hook},body:JSON.stringify({update_id:updateId,message:{message_id:updateId,chat:{id:chatId,type:'private'},text}})});assert.equal(response.status,200);}
 await inbound(1,42,'Хочу записаться на чистку зубов');
 await inbound(2,43,'Сколько стоит имплантация?');
 await inbound(3,44,'Перенесите мою запись на завтра');
 await inbound(4,45,'У меня есть запись на завтра, хочу уточнить время');
 await inbound(5,46,'Здравствуйте');
 await inbound(6,47,'Хочу записаться, у меня жалоба на прошлый визит'); // A specific triage reason is not replaced by a generic lead task.
 await inbound(1,42,'Хочу записаться на чистку зубов'); // Telegram retries are idempotent.
 await inbound(7,42,'Сколько стоит чистка?'); // Existing conversation, not a new lead.
 const manual=await req('/api/manual','GET',null,auth.data.token);assert.equal(manual.status,200);assert.equal(manual.data.tasks.length,4);
 assert.deepEqual(manual.data.tasks.map(task=>task.patientId).sort(),['tg_42','tg_43','tg_44','tg_45']);
 const leadTasks=manual.data.tasks.filter(task=>task.source===SOURCE),bookingTasks=manual.data.tasks.filter(task=>task.source===BOOKING_SOURCE);assert.equal(leadTasks.length,2);assert.equal(bookingTasks.length,2);
 for(const task of leadTasks){assert.equal(task.title,'Связаться с новым обращением в течение 15 минут');assert.ok(Date.parse(task.dueAt)>Date.now());assert.ok(Date.parse(task.dueAt)<=Date.now()+SLA_MS+1000);}
 for(const task of bookingTasks){assert.equal(task.title,'Проверить вопрос по существующей записи');assert.equal(task.dueAt,null);assert.equal(task.due,'без срока');}
 for(const id of [42,43,44,45,46,47]){const chat=await req('/api/telegram/conversations/'+id,'GET',null,auth.data.token);assert.equal(chat.status,200);assert.equal(chat.data.messages.some(message=>message.direction==='out'),false);if(id===47){assert.equal(chat.data.mode,'waiting');assert.match(chat.data.handoff.reason,/Жалоба/);}}
 assert.equal(telegramSends,0);assert.equal(manual.data.patients.length,0,'не создана карточка/запись на приём');
 const audit=await req('/api/manage/audit','GET',null,auth.data.token);assert.equal(audit.status,200);assert.equal(audit.data.items.filter(item=>item.action==='lead_followup_task_created').length,2);
});

test('первый запрос о записи не отправляет сообщение пациенту даже при включённом автоответе',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-lead-silent-'));
 const key='setup-token-at-least-24-characters',hook='webhook-secret-at-least-24-characters',outbox=[];
 const app=createServer({env:{ADMIN_TOKEN:key,TELEGRAM_BOT_TOKEN:'fake-telegram-token',TELEGRAM_WEBHOOK_SECRET:hook,GEMINI_API_KEY:'fake-ai-key',AI_AUTO_REPLY:'true'},dataFile:path.join(dir,'state.json'),fetch:async(url,options)=>{
  if(String(url).includes('sendMessage')){outbox.push(JSON.parse(options.body));return {ok:true,json:async()=>({ok:true,result:{message_id:100+outbox.length}})};}
  throw Error('new lead request must not call a model or another external service');
 }});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 async function req(url,method='GET',data,token){const response=await fetch(root+url,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,data:await response.json()};}
 const auth=await req('/api/auth/bootstrap','POST',{login:'manager',name:'Управляющий',password:'Strongpass123456',setupToken:key});assert.equal(auth.status,200);
 const inbound=await fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':hook},body:JSON.stringify({update_id:1,message:{message_id:1,chat:{id:77,type:'private'},text:'Хочу записаться на консультацию'}})});assert.equal(inbound.status,200);
 await new Promise(resolve=>setTimeout(resolve,50));assert.deepEqual(outbox,[]);
 const chat=await req('/api/telegram/conversations/77','GET',null,auth.data.token);assert.equal(chat.data.mode,'waiting');assert.equal(chat.data.messages.length,1);assert.equal(chat.data.messages[0].direction,'in');
 const manual=await req('/api/manual','GET',null,auth.data.token);assert.equal(manual.data.tasks.length,1);assert.equal(manual.data.tasks[0].patientId,'tg_77');
});
