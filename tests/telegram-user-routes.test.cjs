'use strict';
require('./session-fixture.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('../src/app');

class FakeSession{constructor(){this._entities=new Map();this.state=null;}getUpdateState(){return this.state;}setUpdateState(value){this.state=value;}async processEntities(){}}
class FakeClient{
 constructor(session,id,hash,options){this.session=session;this.apiId=id;this.apiHash=hash;this.options=options;this.disconnected=false;this.sent=[];this.updates={on:(_builder,handler)=>{this.handler=handler;},catch:handler=>{this.errorHandler=handler;}};}
 async connect(){return true;}async isUserAuthorized(){return true;}async getMe(){return {id:999,bot:false};}
 async sendMessage(peer,params){this.sent.push({peer,params});return {id:101};}
 onDisconnect(handler){this.disconnectHandler=handler;}onReconnect(handler){this.reconnectHandler=handler;}async destroy(){this.destroyed=true;}
}

test('the dedicated Telegram user account is the active transport for CRM inbox and staff replies',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-telegram-user-')),dataFile=path.join(dir,'state.json'),setup='telegram-user-account-setup-token-123456';let client;
 const env={ADMIN_TOKEN:setup,TELEGRAM_API_ID:'123456',TELEGRAM_API_HASH:'a'.repeat(32),TELEGRAM_SESSION:'1'+'b'.repeat(64),AI_AUTO_REPLY:'false'};
 const app=createServer({env,dataFile,fetch:async()=>{throw Error('no Bot API or external provider should be called');},telegramUserDependencies:{createSession:()=>new FakeSession(),createClient:(...args)=>client=new FakeClient(...args),NewMessage:class NewMessage{constructor(options){this.options=options;}}}});
 await app.ready;await app.telegramReady;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));await new Promise(resolve=>setTimeout(resolve,20));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,token=await require('./session-fixture.cjs').session(root,setup),headers={Authorization:'Bearer '+token};
 const channels=await global.fetch(root+'/api/channels',{headers}).then(response=>response.json()),telegram=channels.items.find(item=>item.id==='telegram');assert.equal(telegram.configured,true);assert.equal(telegram.transport,'user-account');assert.equal(telegram.health,'ready');assert.equal(channels.aiAutoReplyEnabled,false);
 await client.handler({isPrivate:true,message:{id:7,peerId:{className:'PeerUser',userId:'445566'},senderId:{toString:()=> '445566'},sender:{firstName:'Тестовый',lastName:'Пользователь'},out:false,message:'Тестовое обращение',date:1700000000}});
 const inbox=await global.fetch(root+'/api/telegram/conversations',{headers}).then(response=>response.json());assert.equal(inbox.items.length,1);assert.equal(inbox.items[0].id,'445566');assert.equal(inbox.items[0].channel,'telegram');assert.match(inbox.items[0].name,/Тестовый Пользователь/);
 const response=await global.fetch(root+'/api/telegram/conversations/445566/send',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({text:'Ответ из CRM',requestId:'telegram-user-send-000001'})});assert.equal(response.status,200);assert.deepEqual(client.sent,[{peer:'445566',params:{message:'Ответ из CRM',parseMode:false}}]);
 const chat=await global.fetch(root+'/api/telegram/conversations/445566',{headers}).then(result=>result.json());assert.equal(chat.messages.at(-1).author,'admin');assert.equal(chat.messages.at(-1).text,'Ответ из CRM');
 const webhook=await global.fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(webhook.status,410);const setupResponse=await global.fetch(root+'/api/setup-webhook',{method:'POST',headers});assert.equal(setupResponse.status,410);
});

test('legacy Bot API environment variables fail closed instead of configuring a fallback',()=>{
 assert.throws(()=>createServer({env:{TELEGRAM_BOT_TOKEN:'fake-token'},dataFile:path.join(os.tmpdir(),'never-created.json')}),/legacy_telegram_configuration_removed/);
 assert.throws(()=>createServer({env:{TELEGRAM_WEBHOOK_SECRET:'fake-secret'},dataFile:path.join(os.tmpdir(),'never-created.json')}),/legacy_telegram_configuration_removed/);
});
