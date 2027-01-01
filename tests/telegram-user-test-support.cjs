'use strict';

// Fake the MTProto user-account transport at the client boundary. Inbound
// messages are delivered to the registered NewMessage listener directly; no
// HTTP webhook or Telegram network endpoint is part of this fixture.
const {createServer: createApplicationServer}=require('../apps/api/src/app');
const {serveFrontendAsset}=require('../scripts/web-assets.cjs');

class TestSession {
 constructor(){this._entities=new Map();this._updateState=null;}
 getUpdateState(){return this._updateState;}
 setUpdateState(value){this._updateState=value;}
 async processEntities(rows=[]){for(const row of rows){if(Array.isArray(row)&&row.length>=2)this._entities.set(String(row[0]),row);}}
}
class TestClient {
 constructor(session,apiId,apiHash,settings,sendFetch){
  this.session=session;this.apiId=apiId;this.apiHash=apiHash;this.settings=settings;this.sendFetch=sendFetch;
  this.disconnected=false;this.nextId=1;this.handler=null;
  this.updates={on:(_builder,handler)=>{this.handler=handler;},catch:handler=>{this.updateErrorHandler=handler;}};
 }
 async connect(){return true;}
 async isUserAuthorized(){return true;}
 async getMe(){return {id:424242,bot:false};}
 async sendMessage(peer,params){
  const messageId=this.nextId++;
  if(this.sendFetch){
   const response=await this.sendFetch('https://mtproto.invalid/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({peerId:String(peer),text:params.message}),redirect:'error'});
   if(response?.ok===false)throw Error('synthetic_send_failed');
  }
  return {id:messageId};
 }
 onDisconnect(handler){this.disconnectHandler=handler;}
 onReconnect(handler){this.reconnectHandler=handler;}
 async destroy(){this.destroyed=true;this.disconnected=true;}
 async emitIncoming({peerId,messageId,text,firstName='',lastName=''}){
  if(typeof this.handler!=='function')throw Error('telegram_user_listener_unavailable');
  await this.handler({
   isPrivate:true,
   message:{
    peerId:{className:'PeerUser',userId:String(peerId)},out:false,id:Number(messageId),message:String(text||''),date:Math.floor(Date.now()/1000),
    sender:{firstName,lastName}
   }
  });
 }
}
class TestNewMessage {constructor(options){this.options=options;}}
const serversByPort=new Map();

async function receiveTelegramMessage(target,message){
 let server=target;
 if(typeof target==='string'){
  let port;try{port=new URL(target).port;}catch(_){}
  server=serversByPort.get(String(port));
 }
 if(!server||typeof server.receiveTelegramMessage!=='function')throw Error('telegram_test_server_not_found');
 return server.receiveTelegramMessage(message);
}

function createServer(options={}){
 const env={...(options.env||process.env)};
 // Old bot/webhook variables in historical test fixtures are intentionally not
 // forwarded into the application. Tests use a fake, already-authorized user.
 delete env.TELEGRAM_BOT_TOKEN;delete env.TELEGRAM_WEBHOOK_SECRET;delete env.TELEGRAM_WEBHOOK_BASE_URL;delete env.TENANT_BOT_ENCRYPTION_KEY;
 env.TELEGRAM_API_ID=env.TELEGRAM_API_ID||'123456';
 env.TELEGRAM_API_HASH=env.TELEGRAM_API_HASH||'a'.repeat(32);
 env.TELEGRAM_SESSION=env.TELEGRAM_SESSION||'1'+'b'.repeat(64);
 const clients=[];
 const sendFetch=typeof options.fetch==='function'?options.fetch:null;
 const telegramUserDependencies=options.telegramUserDependencies||{
  createSession:()=>new TestSession(),
  createClient:(session,id,hash,settings)=>{const client=new TestClient(session,id,hash,settings,sendFetch);clients.push(client);return client;},
  NewMessage:TestNewMessage
 };
 const server=createApplicationServer({...options,env,telegramUserDependencies});
 // Legacy UI journey tests need a same-origin browser harness. This wrapper
 // composes the static Frontend and API only in tests; apps/api never serves it.
 const apiRequestHandlers=server.listeners('request');
 server.removeAllListeners('request');
 server.on('request',(req,res)=>{
  if(serveFrontendAsset(req,res))return;
  for(const handler of apiRequestHandlers)handler.call(server,req,res);
 });
 const originalReady=server.ready,listen=server.listen.bind(server);
 server.ready=Promise.all([originalReady,server.telegramReady]).then(()=>undefined);
 const registerPort=()=>{const address=server.address();if(address?.port)serversByPort.set(String(address.port),server);};
 server.listen=(...args)=>{
  let callback;if(typeof args.at(-1)==='function')callback=args.pop();
  const start=()=>{
   if(callback)listen(...args,(...callbackArgs)=>{registerPort();callback(...callbackArgs);});
   else{listen(...args);server.once('listening',registerPort);}
  };
  server.ready.then(start);return server;
 };
 server.once('close',()=>{for(const [port,entry] of serversByPort)if(entry===server)serversByPort.delete(port);});
 server.receiveTelegramMessage=async message=>{
  await server.ready;
  const client=clients.at(-1);if(!client)throw Error('telegram_user_client_unavailable');
  await client.emitIncoming(message);
  return {status:200,data:{ok:true}};
 };
 return server;
}
module.exports={createServer,receiveTelegramMessage};
