'use strict';
require('./session-fixture.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createServer}=require('./telegram-user-test-support.cjs');

function jsonResponse(data,status=200){return {ok:status>=200&&status<300,status,json:async()=>data};}
async function start(t,env,fetch,extra={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-channels-')),server=createServer({env,fetch,dataFile:path.join(dir,'state.json'),...extra});
 await server.ready;await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const root='http://127.0.0.1:'+server.address().port;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const session=require('./session-fixture.cjs'),token=await session.session(root,env.ADMIN_TOKEN);
 async function request(url,method='GET',data){const response=await fetchInTest(root+url,{method,headers:{Authorization:'Bearer '+token,...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});let body;try{body=await response.json();}catch(_){body=await response.text();}return {status:response.status,body};}
 return {server,root,token,request};
}
const fetchInTest=(...args)=>global.fetch(...args);
const post=(root,url,payload,headers={})=>fetchInTest(root+url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)});
const seedState=(file,state)=>fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});

test('VK webhook creates an inbox conversation; no AI reply without a configured AI provider',async t=>{
 const env={ADMIN_TOKEN:'vk-setup-key-for-integration-tests-123456',VK_GROUP_ID:'12345',VK_COMMUNITY_ACCESS_TOKEN:'vk-private-token',VK_CALLBACK_SECRET:'vk-hook-secret',VK_CONFIRMATION_TOKEN:'vk-confirm-code'};const sent=[];
 const outbound=async(url,options={})=>{if(url==='https://api.vk.com/method/messages.send'){sent.push({url,options});return jsonResponse({response:777});}throw Error('unexpected external request '+url);};
 const app=await start(t,env,outbound);
 const status=await app.request('/api/channels');assert.equal(status.status,200);assert.equal(status.body.aiAutoReplyEnabled,true);assert.equal(status.body.items.find(x=>x.id==='vk').configured,true);assert.equal(status.body.items.find(x=>x.id==='gmail').configured,false);assert.doesNotMatch(JSON.stringify(status.body),/vk-private-token|vk-hook-secret/);
 let response=await post(app.root,'/api/vk/callback',{type:'confirmation',group_id:12345,secret:'vk-hook-secret'});assert.equal(response.status,200);assert.equal(await response.text(),'vk-confirm-code');
 response=await post(app.root,'/api/vk/callback',{type:'message_new',group_id:12345,secret:'wrong',event_id:'bad',object:{message:{peer_id:2000000001,text:'hello'}}});assert.equal(response.status,403);
 const event={type:'message_new',group_id:12345,secret:'vk-hook-secret',event_id:'vk-event-1',object:{message:{id:10,peer_id:2000000001,from_id:7654321,date:1700000000,text:'Хочу записаться на чистку'}}};
 response=await post(app.root,'/api/vk/callback',event);assert.equal(response.status,200);assert.deepEqual(await response.json(),{response:'ok'});
 await post(app.root,'/api/vk/callback',event);
 const inbox=await app.request('/api/telegram/conversations');assert.equal(inbox.status,200);assert.equal(inbox.body.items.length,1);assert.equal(inbox.body.items[0].id,'vk_2000000001');assert.equal(inbox.body.items[0].channel,'vk');
 const chat=await app.request('/api/telegram/conversations/vk_2000000001');assert.equal(chat.status,200);assert.equal(chat.body.channel,'vk');assert.equal(chat.body.patientReference,'vk_2000000001');assert.equal(chat.body.messages.length,1);assert.equal(chat.body.messages[0].text,'Хочу записаться на чистку');
 const tasks=await app.request('/api/manual');assert.equal(tasks.body.tasks.length,1);assert.equal(tasks.body.tasks[0].patientId,'vk_2000000001');
 const search=await app.request('/api/patients/search?q=VK');assert.equal(search.status,200);assert.equal(search.body.items.length,1);assert.equal(search.body.items[0].id,'vk_2000000001');
 const send=await app.request('/api/telegram/conversations/vk_2000000001/send','POST',{text:'Ответ сотрудника',requestId:'vk-send-request-00000001'});assert.equal(send.status,200);assert.equal(sent.length,1);const form=new URLSearchParams(sent[0].options.body);assert.equal(form.get('peer_id'),'2000000001');assert.equal(form.get('message'),'Ответ сотрудника');assert.equal(form.get('access_token'),'vk-private-token');
 const after=await app.request('/api/telegram/conversations/vk_2000000001');assert.equal(after.body.messages.at(-1).direction,'out');assert.equal(after.body.messages.at(-1).author,'admin');assert.equal((await app.request('/api/telegram/conversations/vk_2000000001/resume','POST',{})).status,503);
});

test('WhatsApp GET challenge and signed POST are verified; only matching phone receives CRM replies',async t=>{
 const env={ADMIN_TOKEN:'wa-setup-key-for-integration-tests-123456',WHATSAPP_ACCESS_TOKEN:'wa-private-token',WHATSAPP_PHONE_NUMBER_ID:'12345678901',WHATSAPP_VERIFY_TOKEN:'verify-token',WHATSAPP_APP_SECRET:'app-secret'};const sent=[];
 const outbound=async(url,options={})=>{if(url==='https://graph.facebook.com/v23.0/12345678901/messages'){sent.push({url,options});return jsonResponse({messages:[{id:'wamid.out-1'}]});}throw Error('unexpected external request '+url);};
 const app=await start(t,env,outbound);
 let response=await fetchInTest(app.root+'/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify-token&hub.challenge=abc123');assert.equal(response.status,200);assert.equal(await response.text(),'abc123');
 response=await fetchInTest(app.root+'/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123');assert.equal(response.status,403);
 const payload={object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'12345678901'},contacts:[{wa_id:'491234567890',profile:{name:'Anna'}}],messages:[{id:'wamid.in-1',from:'491234567890',timestamp:'1700000000',type:'text',text:{body:'Hallo, ich habe eine Frage'}}]}}]}]},raw=JSON.stringify(payload),signature='sha256='+crypto.createHmac('sha256','app-secret').update(Buffer.from(raw)).digest('hex');
 response=await fetchInTest(app.root+'/api/whatsapp/webhook',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+'0'.repeat(64)},body:raw});assert.equal(response.status,403);
 response=await fetchInTest(app.root+'/api/whatsapp/webhook',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':signature},body:raw});assert.equal(response.status,200);
 response=await fetchInTest(app.root+'/api/whatsapp/webhook',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':signature},body:raw});assert.equal(response.status,200);
 const inbox=await app.request('/api/telegram/conversations');assert.equal(inbox.body.items.length,1);assert.equal(inbox.body.items[0].id,'wa_491234567890');assert.equal(inbox.body.items[0].channel,'whatsapp');
 const chat=await app.request('/api/telegram/conversations/wa_491234567890');assert.equal(chat.status,200);assert.equal(chat.body.messages.length,1);assert.equal(chat.body.name,'Anna');
 const sentReply=await app.request('/api/telegram/conversations/wa_491234567890/send','POST',{text:'Hallo, wir melden uns.',requestId:'wa-send-request-00000001'});assert.equal(sentReply.status,200);assert.equal(sent.length,1);assert.equal(JSON.parse(sent[0].options.body).to,'491234567890');assert.equal(JSON.parse(sent[0].options.body).text.body,'Hallo, wir melden uns.');assert.equal(sent[0].options.headers.authorization,'Bearer wa-private-token');
 const status=await app.request('/api/channels');assert.equal(status.body.aiAutoReplyEnabled,true);
});

test('Gmail poll imports a new email and CRM replies in the original Gmail thread',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-gmail-seed-')),dataFile=path.join(dir,'state.json');seedState(dataFile,{updates:[],conversations:{},sends:{},jobs:[],channelState:{gmailHistoryId:'123'}});
 const env={ADMIN_TOKEN:'gmail-setup-key-for-integration-tests-123456',GMAIL_ADDRESS:'clinic@gmail.com',GMAIL_CLIENT_ID:'client-id',GMAIL_CLIENT_SECRET:'client-secret',GMAIL_REFRESH_TOKEN:'refresh-token'};const calls=[];
 const raw=['From: Patient <patient@example.net>','To: Clinic <clinic@gmail.com>','Subject: Стоимость','Message-ID: <incoming@example.net>','Date: Tue, 14 Nov 2023 22:13:20 +0000','Content-Type: text/plain; charset=UTF-8','','Сколько стоит чистка зубов?'].join('\r\n');
 const outbound=async(url,options={})=>{calls.push({url,options});
  if(url==='https://oauth2.googleapis.com/token')return jsonResponse({access_token:'gmail-access',expires_in:3600});
  if(url.endsWith('/profile'))return jsonResponse({historyId:'123',emailAddress:'clinic@gmail.com'});
  if(url.includes('/history?'))return jsonResponse({historyId:'456',history:[{messagesAdded:[{message:{id:'gmail-message-1',threadId:'gmail-thread-1',labelIds:['INBOX']}}]}]});
  if(url.includes('/messages/gmail-message-1?format=raw'))return jsonResponse({id:'gmail-message-1',threadId:'gmail-thread-1',raw:Buffer.from(raw).toString('base64url')});
  if(url.endsWith('/messages/send'))return jsonResponse({id:'gmail-sent-1',threadId:'gmail-thread-1'});
  throw Error('unexpected Gmail URL '+url);
 };
 const app=createServer({env,fetch:outbound,dataFile,mailruDependencies:{}});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,session=require('./session-fixture.cjs'),token=await session.session(root,env.ADMIN_TOKEN);
 async function req(url,method='GET',data){const response=await fetchInTest(root+url,{method,headers:{Authorization:'Bearer '+token,...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,body:await response.json()};}
 let inbox;for(let i=0;i<100;i++){inbox=await req('/api/telegram/conversations');if(inbox.body.items.length)break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(inbox.body.items.length,1);const item=inbox.body.items[0];assert.equal(item.channel,'gmail');assert.match(item.id,/^gmail_[a-f0-9]{32}$/);
 const chat=await req('/api/telegram/conversations/'+item.id);assert.equal(chat.status,200);assert.match(chat.body.messages[0].text,/Сколько стоит чистка/);assert.equal(chat.body.patientReference,item.id);assert.equal(chat.body.mode,'waiting');
 const outboundReply=await req('/api/telegram/conversations/'+item.id+'/send','POST',{text:'Мы уточним стоимость.',requestId:'gmail-send-request-0000001'});assert.equal(outboundReply.status,200);
 const sendCall=calls.find(call=>call.url.endsWith('/messages/send'));assert(sendCall);const json=JSON.parse(sendCall.options.body);assert.equal(json.threadId,'gmail-thread-1');const rawReply=Buffer.from(json.raw,'base64url').toString('utf8');assert.match(rawReply,/In-Reply-To: <incoming@example.net>/);assert.match(rawReply,/Message-ID: <crm-[a-f0-9-]+@gmail\.com>/);
 const state=JSON.parse(fs.readFileSync(dataFile,'utf8')),saved=state.conversations[item.id];assert.equal(saved.messages.at(-1).author,'admin');assert.match(saved.replyToMessageId,/^<crm-[a-f0-9-]+@gmail\.com>$/);assert.equal(state.channelState.gmailHistoryId,'456');
});

test('Mail.ru poll uses a read-only UID cursor and manual CRM reply goes through SMTP',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-mailru-seed-')),dataFile=path.join(dir,'state.json');seedState(dataFile,{updates:[],conversations:{},sends:{},jobs:[],channelState:{mailruCursor:{uidValidity:'77',lastUid:0}}});
 const env={ADMIN_TOKEN:'mailru-setup-key-for-integration-tests-123456',MAILRU_ADDRESS:'clinic@mail.ru',MAILRU_APP_PASSWORD:'app-password'};
 const source=Buffer.from(['From: Patient <patient@example.net>','To: Clinic <clinic@mail.ru>','Subject: Первичный вопрос','Message-ID: <mailru-in@example.net>','Date: Tue, 14 Nov 2023 22:13:20 +0000','Content-Type: text/plain; charset=UTF-8','','Здравствуйте, хочу уточнить цену.'].join('\r\n'));
 const calls={fetch:0,release:0,send:[],closed:0};
 class FakeImapFlow{
  constructor(options){this.options=options;this.usable=false;}
  async connect(){this.usable=true;this.mailbox={uidValidity:77,uidNext:2};}
  async getMailboxLock(_name,options){assert.equal(options.readOnly,true);return {release:()=>calls.release++};}
  async *fetch(range,query,options){calls.fetch++;assert.equal(range,'1:1');assert.deepEqual(query,{uid:true,source:true,internalDate:true});assert.deepEqual(options,{uid:true});yield {uid:1,source,internalDate:new Date('2023-11-14T22:13:20Z')};}
  async logout(){this.usable=false;}
 }
 const deps={ImapFlow:FakeImapFlow,createTransport:options=>({options,async sendMail(message){calls.send.push(message);return {messageId:'<mailru-out@example.mail.ru>'};},close(){calls.closed++;}})};
 const app=createServer({env,dataFile,mailruDependencies:deps});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,session=require('./session-fixture.cjs'),token=await session.session(root,env.ADMIN_TOKEN);
 async function req(url,method='GET',data){const response=await fetchInTest(root+url,{method,headers:{Authorization:'Bearer '+token,...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,body:await response.json()};}
 let inbox;for(let i=0;i<100;i++){inbox=await req('/api/telegram/conversations');if(inbox.body.items.length)break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(inbox.body.items.length,1);const item=inbox.body.items[0];assert.equal(item.channel,'mailru');assert.match(item.id,/^mailru_[a-f0-9]{32}$/);const chat=await req('/api/telegram/conversations/'+item.id);assert.equal(chat.body.messages.length,1);assert.match(chat.body.messages[0].text,/Здравствуйте/);
 const reply=await req('/api/telegram/conversations/'+item.id+'/send','POST',{text:'Ответ из CRM',requestId:'mailru-send-request-0000001'});assert.equal(reply.status,200);assert.equal(calls.send.length,1);assert.equal(calls.send[0].to,'patient@example.net');assert.equal(calls.send[0].inReplyTo,'<mailru-in@example.net>');assert.equal(calls.send[0].text,'Ответ из CRM');
 const state=JSON.parse(fs.readFileSync(dataFile,'utf8'));assert.equal(state.channelState.mailruCursor.uidValidity,'77');assert.equal(state.conversations[item.id].messages.at(-1).author,'admin');assert.equal(state.emailMessageThreads['<mailru-out@example.mail.ru>'],item.id);
});
