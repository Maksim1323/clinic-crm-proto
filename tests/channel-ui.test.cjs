'use strict';
require('./session-fixture.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');
const {createServer}=require('./telegram-user-test-support.cjs');

const jsonResponse=data=>({ok:true,status:200,json:async()=>data});
test('общий inbox показывает VK как отдельный канал и отправляет ответ сотрудника из CRM',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-channel-ui-')),setup='channel-ui-setup-token-at-least-24-chars',hook='channel-ui-vk-secret',outgoing=[];
 const app=createServer({env:{ADMIN_TOKEN:setup,VK_GROUP_ID:'12345',VK_COMMUNITY_ACCESS_TOKEN:'vk-token',VK_CALLBACK_SECRET:hook,VK_CONFIRMATION_TOKEN:'confirm'},dataFile:path.join(dir,'state.json'),fetch:async(url,options={})=>{if(String(url)==='https://api.vk.com/method/messages.send'){outgoing.push(new URLSearchParams(options.body));return jsonResponse({response:900});}throw Error('unexpected external request');}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));const root='http://127.0.0.1:'+app.address().port;
 const close=async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});};t.after(close);
 await require('./session-fixture.cjs').session(root,setup);
 const webhook=await fetch(root+'/api/vk/callback',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'message_new',group_id:12345,secret:hook,event_id:'ui-event-1',object:{message:{id:1,peer_id:987654,from_id:77,date:1700000000,text:'Добрый день'}}})});assert.equal(webhook.status,200);
 class LocalResources extends ResourceLoader{fetch(url,options){return url.startsWith(root+'/')?super.fetch(url,options):null;}}
 const errors=[],vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
 const dom=await JSDOM.fromURL(root+'/',{resources:new LocalResources(),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:vc,beforeParse(window){window.fetch=(url,options)=>fetch(new URL(url,root),options);}});t.after(()=>dom.window.close());
 const w=dom.window,d=w.document;await new Promise(resolve=>w.addEventListener('load',resolve));
 d.getElementById('crm-login-username').value='fixture-manager';d.getElementById('crm-login-password').value='Fixture-password-123456';await w.tgLogin();
 assert.equal(w.getTelegramInboxCount(),1);assert.match(d.getElementById('inbox-list').textContent,/VK/);await w.tgSelect('vk_987654');
 assert.equal(w.crmSelectedChat().channel,'vk');assert.match(d.getElementById('tg-chat-name').textContent,/VK/);assert.match(d.getElementById('tg-messages').textContent,/Добрый день/);
 d.getElementById('tg-input').value='Ответ из CRM';await w.tgSend();assert.equal(outgoing.length,1);assert.equal(new URLSearchParams(outgoing[0]).get('message'),'Ответ из CRM');assert.match(d.getElementById('tg-status').textContent,/VK/);
 assert.deepEqual(errors,[]);
});
