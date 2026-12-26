'use strict';
// Legacy Bot API-shaped fixtures are converted into an isolated fake MTProto
// user session. The production server never reads bot tokens or accepts its
// webhook; this adapter exists only for the older inbox/workflow test cases.
const {createServer:baseCreateServer}=require('../src/app');
class TestSession{
 constructor(){this._entities=new Map();this._updateState=null;}
 getUpdateState(){return this._updateState;}
 setUpdateState(value){this._updateState=value;}
 async processEntities(rows=[]){for(const row of rows){if(Array.isArray(row)&&row.length>=2)this._entities.set(String(row[0]),row);}}
}
class TestClient{
 constructor(session,apiId,apiHash,settings,sendFetch){this.session=session;this.apiId=apiId;this.apiHash=apiHash;this.settings=settings;this.sendFetch=sendFetch;this.disconnected=false;this.nextId=1;this.updates={on:(_builder,handler)=>{this.handler=handler;},catch:handler=>{this.updateErrorHandler=handler;}};}
 async connect(){return true;}
 async isUserAuthorized(){return true;}
 async getMe(){return {id:424242,bot:false};}
 async sendMessage(peer,params){let messageId=this.nextId++;if(this.sendFetch){const response=await this.sendFetch('https://api.telegram.org/bottest-user-account/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:peer,text:params.message}),redirect:'error'});if(!response?.ok)throw Error('synthetic_send_failed');const body=await response.json();if(body?.ok===false)throw Error('synthetic_send_failed');const returned=Number(body?.result?.message_id);if(Number.isSafeInteger(returned)&&returned>0)messageId=returned;}return {id:messageId};}
 onDisconnect(handler){this.disconnectHandler=handler;}
 onReconnect(handler){this.reconnectHandler=handler;}
 async destroy(){this.destroyed=true;this.disconnected=true;}
}
class TestNewMessage{constructor(options){this.options=options;}}
function createServer(options={}){
 const inputEnv=options.env||process.env,env={...inputEnv};
 const hasLegacyTelegram=!!(env.TELEGRAM_BOT_TOKEN||env.TELEGRAM_WEBHOOK_SECRET);
 if(!hasLegacyTelegram||options.tenantStore||options.testOrganizations||options.testBots||options.telegramUserDependencies)return baseCreateServer(options);
 const webhookSecret=env.TELEGRAM_WEBHOOK_SECRET||'*';delete env.TELEGRAM_BOT_TOKEN;delete env.TELEGRAM_WEBHOOK_SECRET;
 env.TELEGRAM_API_ID=env.TELEGRAM_API_ID||'123456';env.TELEGRAM_API_HASH=env.TELEGRAM_API_HASH||'a'.repeat(32);env.TELEGRAM_SESSION=env.TELEGRAM_SESSION||'1'+'b'.repeat(64);
 const sendFetch=typeof options.fetch==='function'?options.fetch:null;
 const adapted={...options,env,testTelegramWebhook:{secret:webhookSecret},telegramUserDependencies:{
  createSession:()=>new TestSession(),
  createClient:(session,id,hash,settings)=>new TestClient(session,id,hash,settings,sendFetch),
  NewMessage:TestNewMessage,
 }};
 const server=baseCreateServer(adapted),originalReady=server.ready,listen=server.listen.bind(server);
 server.ready=Promise.all([originalReady,server.telegramReady]).then(()=>undefined);
 server.listen=(...args)=>{let callback;if(typeof args.at(-1)==='function')callback=args.pop();server.ready.then(()=>listen(...args,callback));return server;};
 return server;
}
module.exports={createServer};
