'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {readConfig}=require('../apps/api/src/config');
const {createVk}=require('../apps/api/src/integrations/vk');
const {createWhatsApp}=require('../apps/api/src/integrations/whatsapp');
const {createGmail}=require('../apps/api/src/integrations/gmail');
const {createMailru}=require('../apps/api/src/integrations/mailru');

function response(data,status=200){return {ok:status>=200&&status<300,status,json:async()=>data};}
const mime=(headers,body)=>Buffer.from(headers.join('\r\n')+'\r\n\r\n'+body,'utf8');

test('каналы по умолчанию отключены; poll interval валидируется',()=>{
 const config=readConfig({});assert.equal(config.autoEnabled,true);assert.equal(config.channelPollIntervalMs,30000);assert.equal(config.vkGroupId,'');assert.equal(config.gmailRefreshToken,'');
 assert.equal(readConfig({CHANNEL_POLL_INTERVAL_MS:'5000'}).channelPollIntervalMs,30000);assert.equal(readConfig({CHANNEL_POLL_INTERVAL_MS:'45000'}).channelPollIntervalMs,45000);
});

test('VK callback checks the group secret and sends through the community API',async()=>{
 const calls=[];const config={vkGroupId:'12345',vkAccessToken:'vk-secret-token',vkCallbackSecret:'callback-secret',vkConfirmationToken:'confirm-me',vkApiVersion:'5.199'};
 const vk=createVk(config,async(url,options)=>{calls.push({url,options});return response({response:991});});
 const payload={type:'message_new',group_id:12345,secret:'callback-secret',event_id:'event-1',object:{message:{id:7,peer_id:2000000001,from_id:42,date:1700000000,text:'Здравствуйте'}}};
 assert.equal(vk.configured,true);assert.equal(vk.verifyCallback(payload),true);assert.equal(vk.confirmationCode(),'confirm-me');
 const message=vk.parseMessage(payload);assert.equal(message.channel,'vk');assert.equal(message.conversationId,'vk_2000000001');assert.equal(message.eventId,'vk:event-1');assert.equal(message.text,'Здравствуйте');assert.equal(message.aiEligible,true);
 assert.equal(vk.verifyCallback({...payload,group_id:12346}),false);assert.equal(vk.verifyCallback({...payload,secret:'wrong'}),false);assert.equal(vk.parseMessage({...payload,type:'message_allow'}),null);
 const sent=await vk.send('2000000001','Ответ');assert.equal(sent.messageId,'991');assert.equal(calls[0].url,'https://api.vk.com/method/messages.send');assert.equal(calls[0].options.redirect,'error');const params=new URLSearchParams(calls[0].options.body);assert.equal(params.get('peer_id'),'2000000001');assert.equal(params.get('access_token'),'vk-secret-token');assert.equal(params.get('message'),'Ответ');
 await assert.rejects(()=>vk.send('https://example.org','x'),/invalid_destination/);
});

test('WhatsApp validates raw-body HMAC, verify challenge, phone number id, and sends a text',async()=>{
 const calls=[],config={whatsappAccessToken:'wa-access',whatsappPhoneNumberId:'12345678901',whatsappVerifyToken:'wa-verify',whatsappAppSecret:'app-secret',whatsappApiVersion:'v23.0'};
 const wa=createWhatsApp(config,async(url,options)=>{calls.push({url,options});return response({messages:[{id:'wamid.sent'}]});});
 const query=new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':'wa-verify','hub.challenge':'challenge-42'});assert.equal(wa.verifyChallenge(query),'challenge-42');assert.equal(wa.verifyChallenge(new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':'bad','hub.challenge':'x'})),null);
 const payload={object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'12345678901'},contacts:[{wa_id:'491234567890',profile:{name:'Alex'}}],messages:[{id:'wamid.in-1',from:'491234567890',timestamp:'1700000000',type:'text',text:{body:'Guten Tag'}}]}}]}]};
 const messages=wa.parsePayload(payload);assert.equal(messages.length,1);assert.equal(messages[0].channel,'whatsapp');assert.equal(messages[0].conversationId,'wa_491234567890');assert.equal(messages[0].name,'Alex');assert.equal(messages[0].text,'Guten Tag');assert.equal(wa.parsePayload({...payload,entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'999'},messages:payload.entry[0].changes[0].value.messages}}]}]}).length,0);
 const raw=Buffer.from(JSON.stringify(payload)),signature='sha256='+crypto.createHmac('sha256',config.whatsappAppSecret).update(raw).digest('hex');assert.equal(wa.verifySignature(raw,signature),true);assert.equal(wa.verifySignature(raw,'sha256='+'0'.repeat(64)),false);assert.equal(wa.verifySignature(Buffer.from('{}'),signature),false);
 const sent=await wa.send('491234567890','Ответ');assert.equal(sent.messageId,'wamid.sent');assert.equal(calls[0].url,'https://graph.facebook.com/v23.0/12345678901/messages');assert.equal(calls[0].options.headers.authorization,'Bearer wa-access');assert.equal(JSON.parse(calls[0].options.body).text.body,'Ответ');await assert.rejects(()=>wa.send('https://example.org','Ответ'),/invalid_destination/);
});

test('Gmail refreshes OAuth, reads history/message and forms an RFC reply in the same thread',async()=>{
 const calls=[];let rawSent='';const config={gmailAddress:'clinic@gmail.com',gmailClientId:'client-id',gmailClientSecret:'client-secret',gmailRefreshToken:'refresh-token'};
 const raw=mime(['From: Patient Example <patient@example.net>','To: Clinic <clinic@gmail.com>','Subject: Проверка','Message-ID: <incoming-1@example.net>','References: <root@example.net>','Date: Tue, 14 Nov 2023 22:13:20 +0000','Content-Type: text/plain; charset=UTF-8'],'Здравствуйте, хочу уточнить.');
 const gmail=createGmail(config,async(url,options={})=>{
  calls.push({url,options});
  if(url==='https://oauth2.googleapis.com/token')return response({access_token:'access-1',expires_in:3600});
  if(url.endsWith('/profile'))return response({historyId:'101',emailAddress:'clinic@gmail.com'});
  if(url.includes('/history?'))return response({historyId:'202',nextPageToken:'next-2',history:[{messagesAdded:[{message:{id:'gmail-id-1',threadId:'thread-1',labelIds:['INBOX']}}]}]});
  if(url.includes('/messages/gmail-id-1?format=raw'))return response({id:'gmail-id-1',threadId:'thread-1',raw:raw.toString('base64url')});
  if(url.endsWith('/messages/send')){rawSent=JSON.parse(options.body).raw;return response({id:'gmail-sent-id',threadId:'thread-1'});}
  throw Error('unexpected Gmail URL '+url);
 });
 assert.equal(gmail.configured,true);assert.deepEqual(await gmail.profile(),{historyId:'101',emailAddress:'clinic@gmail.com'});
 const history=await gmail.listHistory('100',100);assert.equal(history.historyId,'202');assert.equal(history.nextPageToken,'next-2');assert.equal(history.messages[0].threadId,'thread-1');
 const message=await gmail.readMessage('gmail-id-1');assert.equal(message.channel,'gmail');assert.equal(message.conversationId.length,38);assert.equal(message.address,'patient@example.net');assert.equal(message.replyToMessageId,'<incoming-1@example.net>');assert.deepEqual(message.references,['<root@example.net>']);assert.match(message.text,/Здравствуйте/);
 const sent=await gmail.send({to:message.address,threadId:message.providerConversationId,replyToMessageId:message.replyToMessageId,references:message.references,subject:message.subject,text:'Ответ сотрудника'});assert.equal(sent.messageId,'gmail-sent-id');assert.match(sent.replyMessageId,/^<crm-[a-f0-9-]+@gmail\.com>$/);
 const request=JSON.parse(calls.at(-1).options.body),decoded=Buffer.from(request.raw,'base64url').toString('utf8');assert.equal(request.threadId,'thread-1');assert.match(decoded,/In-Reply-To: <incoming-1@example\.net>/);assert.match(decoded,/References: <root@example\.net> <incoming-1@example\.net>/);assert.match(decoded,/Message-ID: <crm-[a-f0-9-]+@gmail\.com>/);assert.equal(Buffer.from(decoded.split('\r\n\r\n').at(-1).replace(/\r\n/g,''),'base64').toString(),'Ответ сотрудника');assert.equal(calls.filter(x=>x.url==='https://oauth2.googleapis.com/token').length,1);
});

test('Mail.ru polls a read-only UID range, preserves reply headers and closes the connection',async()=>{
 const source=mime(['From: Patient <patient@example.net>','To: Clinic <clinic@mail.ru>','Subject: Вопрос','Message-ID: <mailru-1@example.net>','In-Reply-To: <root@example.net>','References: <root@example.net>','Date: Tue, 14 Nov 2023 22:13:20 +0000','Content-Type: text/plain; charset=UTF-8'],'Текст письма');
 const calls={connect:0,logout:0,release:0,send:[]};
 class FakeImapFlow{
  constructor(options){this.options=options;this.usable=false;}
  async connect(){calls.connect++;this.usable=true;this.mailbox={uidValidity:7,uidNext:2};}
  async getMailboxLock(name,options){assert.equal(name,'INBOX');assert.equal(options.readOnly,true);return {release(){calls.release++;}};}
  async *fetch(range,query,options){assert.equal(range,'1:1');assert.deepEqual(query,{uid:true,source:true,internalDate:true});assert.deepEqual(options,{uid:true});yield {uid:1,source,internalDate:new Date('2023-11-14T22:13:20Z')};}
  async logout(){calls.logout++;this.usable=false;}
 }
 const config={mailruAddress:'clinic@mail.ru',mailruAppPassword:'app-password'};
 const mailru=createMailru(config,{ImapFlow:FakeImapFlow,createTransport:options=>({options,async sendMail(message){calls.send.push(message);return {messageId:'<reply@example.mail.ru>'};},close(){}})});
 const initial=await mailru.poll(null);assert.equal(initial.reset,true);assert.equal(initial.cursor.uidValidity,'7');assert.equal(initial.cursor.lastUid,1);assert.deepEqual(initial.messages,[]);assert.equal(calls.connect,1);
 const result=await mailru.poll({uidValidity:'7',lastUid:0});assert.equal(result.reset,false);assert.equal(result.messages.length,1);assert.equal(result.messages[0].address,'patient@example.net');assert.equal(result.messages[0].messageId,'<mailru-1@example.net>');assert.equal(result.messages[0].inReplyTo,'<root@example.net>');assert.equal(result.messages[0].aiEligible,true);assert.equal(calls.release,2);assert.equal(calls.logout,2);
 const sent=await mailru.send({to:'patient@example.net',subject:'Вопрос',inReplyTo:result.messages[0].messageId,references:result.messages[0].references,text:'Ответ'});assert.equal(sent.messageId,'<reply@example.mail.ru>');assert.equal(calls.send[0].inReplyTo,'<mailru-1@example.net>');assert.deepEqual(calls.send[0].references,['<root@example.net>','<mailru-1@example.net>']);assert.equal(calls.send[0].to,'patient@example.net');mailru.close();
});
