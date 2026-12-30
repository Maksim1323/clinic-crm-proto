'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createTelegram}=require('../src/integrations/telegram');
const {verifyTelegramBot}=require('../src/integrations/telegram-bot-verification');
test('Telegram bot verification uses getMe and rejects wrong or untrusted identities',async()=>{
 const token='123456:'+'a'.repeat(35),calls=[];const external=async(url,body)=>{calls.push({url,body});return {ok:true,result:{id:123456,is_bot:true,username:'synthetic'}};};
 assert.deepEqual(await verifyTelegramBot(token,external),{id:'123456',is_bot:true});assert.deepEqual(calls,[{url:'https://api.telegram.org/bot'+token+'/getMe',body:{}}]);
 for(const value of [{ok:false},{ok:true,result:{id:123457,is_bot:true}},{ok:true,result:{id:123456,is_bot:false}},{ok:true,result:{id:'123456',is_bot:true}},{}])await assert.rejects(verifyTelegramBot(token,async()=>value),/bot_verification_failed/);
 await assert.rejects(verifyTelegramBot(token,async()=>{throw Error('includes fake secret '+token);}),e=>e.message==='bot_verification_failed'&&!String(e.stack).includes(token));
 for(const value of ['bad','1:'+('a'.repeat(35)),'123456:'+('a'.repeat(35))+'/getMe'])await assert.rejects(verifyTelegramBot(value,external),/invalid_bot/);
});
test('webhook inspection is read-only, setup retains pending updates, and deletion does not drop them',async()=>{
 const calls=[],client=createTelegram(async(url,body)=>{calls.push({url,body});return {ok:true,result:url.endsWith('/getWebhookInfo')?{url:'https://example.invalid/previous'}:true};},'test-token');
 const info=await client.getWebhookInfo();assert.equal(info.ok,true);await client.setWebhook('https://example.invalid/new','test-secret');await client.deleteWebhook();
 assert.deepEqual(calls,[{url:'https://api.telegram.org/bottest-token/getWebhookInfo',body:{}},{url:'https://api.telegram.org/bottest-token/setWebhook',body:{url:'https://example.invalid/new',secret_token:'test-secret',allowed_updates:['message'],drop_pending_updates:false}},{url:'https://api.telegram.org/bottest-token/deleteWebhook',body:{drop_pending_updates:false}}]);
});
