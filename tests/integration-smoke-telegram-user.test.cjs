'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {runTelegram}=require('../apps/api/src/security/integration-smoke');

class Session{constructor(){this._entities=new Map();}setUpdateState(){}getUpdateState(){return null;}async processEntities(){}}
class Client{constructor(){this.disconnected=false;this.updates={on(){},catch(){}};}async connect(){}async isUserAuthorized(){return true;}async getMe(){return {id:123,bot:false};}onDisconnect(){}onReconnect(){}async destroy(){this.destroyed=true;}}

test('Telegram integration smoke check uses MTProto without sending a message when an account session is configured',async()=>{
 let created;
  const result=await runTelegram({TELEGRAM_API_ID:'123456',TELEGRAM_API_HASH:'a'.repeat(32),TELEGRAM_SESSION:'1'+'b'.repeat(64)},global.fetch,{telegramUserDependencies:{createSession:()=>new Session(),createClient:()=>created=new Client()}});
 assert.deepEqual(result,{status:'ok',integration:'telegram',transport:'user-account'});assert.equal(created.destroyed,true);
});
