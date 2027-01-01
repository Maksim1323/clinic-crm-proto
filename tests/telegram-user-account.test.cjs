'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTelegramUser,normalizeIncomingUpdate,normalizeUpdateState,normalizeEntityRow}=require('../apps/api/src/integrations/telegram-user');
const {split,join}=require('../apps/api/src/storage/relational-state');

const credentials={telegramApiId:'123456',telegramApiHash:'a'.repeat(32),telegramSession:'1'+'b'.repeat(64)};
class FakeSession{
 constructor(value,options){this.value=value;this.options=options;this._entities=new Map();this._state=null;}
 getUpdateState(){return this._state;}
 setUpdateState(state){this._state=state;}
 async processEntities(rows=[]){for(const row of rows){const normalized=normalizeEntityRow(row);if(normalized)this._entities.set(normalized[0],normalized);}}
}
class FakeClient{
 constructor(session,id,hash,options){this.session=session;this.apiId=id;this.apiHash=hash;this.options=options;this.disconnected=false;this.sent=[];this.updates={on:(builder,handler,options)=>{this.builder=builder;this.handler=handler;this.handlerOptions=options;},catch:handler=>{this.errorHandler=handler;}};}
 async connect(){return true;}
 async isUserAuthorized(){return true;}
 async getMe(){return {id:999,bot:false};}
 async sendMessage(peer,options){this.sent.push({peer,options});return {id:401};}
 onDisconnect(handler){this.disconnectedHandler=handler;}
 onReconnect(handler){this.reconnectedHandler=handler;}
 async destroy(){this.destroyed=true;this.disconnected=true;}
}
function incoming({peer='PeerUser',peerId='12345',id=77,text='Здравствуйте',out=false}={}){return {isPrivate:peer==='PeerUser',message:{id,peerId:{className:peer,userId:peerId},senderId:{toString:()=>peerId},sender:{firstName:'Анна',lastName:'Тест'},out,message:text,date:1700000000}};}

test('Telegram account accepts only a valid user MTProto session and normalizes private inbound messages',()=>{
 assert.equal(createTelegramUser(credentials).configured,true);assert.equal(createTelegramUser({...credentials,telegramApiHash:'bad'}).configured,false);assert.equal(createTelegramUser({...credentials,telegramSession:'not-a-session'}).configured,false);
 const value=normalizeIncomingUpdate(incoming());assert.deepEqual(value,{channel:'telegram',eventId:'telegram-user:12345:77',conversationId:'12345',address:'12345',providerConversationId:'12345',providerMessageId:'77',name:'Анна Тест',senderName:'Анна Тест',text:'Здравствуйте',aiEligible:true,at:'2023-11-14T22:13:20.000Z'});
 assert.equal(normalizeIncomingUpdate(incoming({out:true})),null);assert.equal(normalizeIncomingUpdate(incoming({peer:'PeerChat'})),null);
 const attachment=normalizeIncomingUpdate(incoming({text:''}));assert.equal(attachment.aiEligible,false);assert.match(attachment.text,/откройте Telegram/);
});

test('MTProto session, update cursor and peer access hashes persist without persisting the authorization string',async()=>{
 let instance,savedCursor=[],savedEntities=[],received=[],statuses=[];
 const account=createTelegramUser(credentials,{createSession:(value,options)=>new FakeSession(value,options),createClient:(...args)=>instance=new FakeClient(...args),NewMessage:class NewMessage{constructor(options){this.options=options;}}});
 const hooks={loadState:async()=>({updateState:{pts:10,qts:0,date:20,seq:3,channels:{'987':5}},entities:[['12345','888888','anna','', 'Анна']] }),saveUpdateState:async value=>savedCursor.push(value),saveEntities:async values=>savedEntities.push(...values),onMessage:async value=>received.push(value),onStatus:status=>statuses.push(status)};
 await account.start(hooks);
 assert(account.isReady());assert.equal(instance.builder.options.incoming,true);assert.equal(instance.handlerOptions.independent,true);assert.deepEqual(instance.session.getUpdateState(),{pts:10,qts:0,date:20,seq:3,channels:{'987':5}});assert.equal(instance.session._entities.get('12345')[1],'888888');assert.equal(instance.options.catchUp,true);assert.equal(instance.options.baseLogger.logLevel,'none');
 await instance.handler(incoming());await instance.handler(incoming({id:78,out:true}));await instance.handler(incoming({peer:'PeerChat',id:79}));assert.equal(received.length,1);assert.equal(received[0].conversationId,'12345');
 await instance.session.processEntities([['67890','999999','other','', 'Other']]);assert.equal(savedEntities.length,1);assert.equal(savedEntities[0][0],'67890');
 instance.session.setUpdateState({pts:11,qts:0,date:21,seq:4,channels:{'987':6}});await account.flush();assert.equal(savedCursor.length,1);assert.equal(savedCursor[0].pts,11);assert.equal(Object.hasOwn(savedCursor[0],'authKey'),false);
 const sent=await account.send('12345','Ответ из CRM');assert.deepEqual(sent,{ok:true,messageId:'401'});assert.deepEqual(instance.sent[0],{peer:'12345',options:{message:'Ответ из CRM',parseMode:false}});await assert.rejects(account.send('not-a-chat','x'),/invalid_destination/);
 const disconnected=instance;disconnected.disconnected=true;disconnected.disconnectedHandler();assert.equal(account.isReady(),false);assert.equal(account.needsStart(),true);await account.start(hooks);assert.notEqual(instance,disconnected);assert.equal(disconnected.destroyed,true);assert(account.isReady());
 assert.deepEqual(statuses.at(-1),{state:'ready',issue:''});await account.close();assert.equal(instance.destroyed,true);assert.equal(account.isReady(),false);
});

test('a bot identity is rejected even with valid MTProto credentials',async()=>{
 const bot=createTelegramUser(credentials,{createSession:()=>new FakeSession(),createClient:(...args)=>{const client=new FakeClient(...args);client.getMe=async()=>({id:999,bot:true});return client;},NewMessage:class NewMessage{}});
 await assert.rejects(bot.start(),/telegram_user_connection_failed/);assert.equal(bot.isReady(),false);await bot.close();
});

test('an inbound persistence failure does not advance the durable cursor and forces a reconnect',async()=>{
 let instance,savedCursor=[];const account=createTelegramUser(credentials,{createSession:()=>new FakeSession(),createClient:(...args)=>instance=new FakeClient(...args),NewMessage:class NewMessage{}});
 await account.start({loadState:async()=>({}),saveUpdateState:async value=>savedCursor.push(value),onMessage:async()=>{throw Error('synthetic_store_failure');}});
 const failed=instance;await assert.rejects(failed.handler(incoming()),/synthetic_store_failure/);await account.flush();assert.equal(account.isReady(),false);assert.equal(account.needsStart(),true);
 failed.session.setUpdateState({pts:12,qts:0,date:22,seq:5,channels:{}});await account.flush();assert.equal(savedCursor.length,0);
 await account.close();assert.equal(failed.destroyed,true);
});

test('update cursors and cached peer rows reject malformed persisted values',()=>{
 assert.equal(normalizeUpdateState({pts:-1,qts:0,date:1,seq:1,channels:{}}),null);
 assert.equal(normalizeUpdateState({pts:1,qts:0,date:1,seq:1,channels:JSON.parse('{"__proto__":5}')}),null);
 assert.deepEqual(normalizeEntityRow(['-123','456','Name','phone','x']),['-123','456','Name','phone','x']);assert.equal(normalizeEntityRow(['bad','hash']),null);
});

test('Telegram update cursor and peer entities survive the relational-state root round trip',()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[],channelState:{telegramUpdateState:{pts:7,qts:0,date:11,seq:3,channels:{}},telegramEntities:[['123','456','name','','Peer']]},channelHealth:{telegram:{state:'ready'}}};
 assert.deepEqual(join(split(state)),state);
});
