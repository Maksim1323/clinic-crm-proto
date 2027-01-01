'use strict';
require('./session-fixture.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./telegram-user-test-support.cjs');

test('включённый автоответ можно вернуть для VK без настроенного Telegram',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-vk-resume-')),dataFile=path.join(dir,'state.json'),setup='vk-resume-setup-token-at-least-24-chars';
 fs.writeFileSync(dataFile,JSON.stringify({updates:[],conversations:{vk_10001:{id:'vk_10001',channel:'vk',channelAddress:'10001',providerConversationId:'10001',name:'VK · 7',messages:[{id:'m1',direction:'in',channel:'vk',text:'Здравствуйте',at:new Date().toISOString()}],mode:'assigned',modeVersion:1}},sends:{},jobs:[]}));
 const sent=[];const fakeFetch=async(url,options={})=>{if(url==='https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')return {ok:true,status:200,json:async()=>({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({action:'reply',reply:'Здравствуйте! Какой вопрос вас интересует?',reason:'',summary:''})}]}}]})};if(url==='https://api.vk.com/method/messages.send'){sent.push(options);return {ok:true,status:200,json:async()=>({response:777})};}throw Error('unexpected provider request '+url);};
 const app=createServer({env:{ADMIN_TOKEN:setup,VK_GROUP_ID:'12345',VK_COMMUNITY_ACCESS_TOKEN:'vk-token',VK_CALLBACK_SECRET:'vk-secret',VK_CONFIRMATION_TOKEN:'confirm',GEMINI_API_KEY:'fake-key',AI_AUTO_REPLY:'true'},dataFile,fetch:fakeFetch});await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port,token=await require('./session-fixture.cjs').session(root,setup),headers={Authorization:'Bearer '+token};
 const detail=await global.fetch(root+'/api/telegram/conversations/vk_10001',{headers}).then(response=>response.json());assert.equal(detail.channelConfigured,true);assert.equal(detail.autoEnabled,true);
 const result=await global.fetch(root+'/api/telegram/conversations/vk_10001/resume',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'});assert.equal(result.status,200);
 const event={type:'message_new',group_id:12345,secret:'vk-secret',event_id:'vk-resume-incoming',object:{message:{id:2,peer_id:10001,from_id:7,date:1700000000,text:'Здравствуйте, подскажите, пожалуйста'}}};const incoming=await global.fetch(root+'/api/vk/callback',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(event)});assert.equal(incoming.status,200);
 let updated;for(let i=0;i<100;i++){updated=await global.fetch(root+'/api/telegram/conversations/vk_10001',{headers}).then(response=>response.json());if(updated.messages.some(message=>message.author==='ai'))break;await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(updated.messages.at(-1).text,'Здравствуйте! Какой вопрос вас интересует?');assert.equal(updated.messages.at(-1).channel,'vk');assert.equal(sent.length,1);const form=new URLSearchParams(sent[0].body);assert.equal(form.get('peer_id'),'10001');assert.equal(form.get('message'),'Здравствуйте! Какой вопрос вас интересует?');
});
