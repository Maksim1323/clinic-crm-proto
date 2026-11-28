const sessionFixture=require('./session-fixture.cjs');
'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');const {createServer}=require('../src/app');

test('Карточка показывает источник, не затирает новую версию при одновременном редактировании',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-card-ui-')),token='test-admin-token-long-enough-123456',secret='test_webhook_secret_1234567890',sent=[];
  const env={ADMIN_TOKEN:token,TELEGRAM_BOT_TOKEN:'fake',TELEGRAM_WEBHOOK_SECRET:secret,GEMINI_API_KEY:'fake',AI_AUTO_REPLY:'true'};
  const mock=async(url,opts)=>{if(url.includes('sendMessage')){sent.push(JSON.parse(opts.body));return {ok:true,json:async()=>({ok:true,result:{message_id:sent.length}})};}return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify({action:'reply',reply:'Спасибо, информация добавлена.',reason:'',summary:''})}]}}]})};};
  const app=createServer({env,fetch:mock,dataFile:path.join(dir,'data.json')});await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
  const root='http://127.0.0.1:'+app.address().port;await sessionFixture.session(root,token);let num=10;
  async function incoming(text){const id=num++;await fetch(root+'/api/telegram/webhook',{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:123,type:'private'},text}})});}
  async function wait(fn){for(let i=0;i<250;i++){if(await fn())return;await new Promise(r=>setTimeout(r,5));}assert.fail('не дождались');}
  await incoming('Позовите администратора');await wait(()=>sent.length===1);
  class Local extends ResourceLoader {fetch(url,options){return url.startsWith(root+'/')?super.fetch(url,options):null;}}
  const errors=[],virtualConsole=new VirtualConsole();virtualConsole.on('jsdomError',e=>errors.push(e.message));
  const dom=await JSDOM.fromURL(root+'/',{runScripts:'dangerously',resources:new Local(),pretendToBeVisual:true,virtualConsole,beforeParse(w){w.fetch=(url,options)=>fetch(new URL(url,root),options);}});t.after(()=>dom.window.close());
  await new Promise(r=>dom.window.addEventListener('load',r));const w=dom.window,d=w.document;d.getElementById('crm-login-username').value=sessionFixture.credentials.login;d.getElementById('crm-login-password').value=sessionFixture.credentials.password;await w.tgLogin();await w.tgSelect('123');
  await incoming('Меня зовут Иван, мой телефон: +7 999 123-45-67');
  await wait(async()=>{await w.tgRefresh(true);return d.getElementById('tg-chat-name').textContent==='Иван';});
  assert.equal(d.getElementById('tg-patient-name-source').textContent,'Из Telegram · не проверено');assert.equal(d.getElementById('tg-patient-phone-source').textContent,'Из Telegram · не проверено');
  w.tgEditPatient();assert.equal(d.getElementById('tg-pf-show-name').checked,true);d.getElementById('tg-pf-admin').value='Сотрудник';d.getElementById('tg-pf-show-name').checked=false;d.getElementById('tg-pf-show-phone').checked=false;await w.tgSavePatient();
  assert.equal(d.getElementById('tg-chat-name').textContent,'Иван');assert.equal(d.getElementById('tg-patient-name-source').style.display,'none');
  await w.tgRefresh(true);assert.equal(d.getElementById('tg-patient-phone').closest('.profile-row').style.display,'none');
  w.tgEditPatient();assert.equal(d.getElementById('tg-pf-name').value,'Иван');assert.equal(d.getElementById('tg-pf-show-name').checked,false);d.getElementById('tg-pf-show-name').checked=true;w.tgClosePatient();w.tgEditPatient();assert.equal(d.getElementById('tg-pf-show-name').checked,false);w.tgClosePatient();
  assert.equal(d.getElementById('tg-patient-name-source').textContent,'Из Telegram · не проверено','источник не изменённых полей сохранён');
  w.tgEditPatient();d.getElementById('tg-pf-admin').value='Новое значение';
  await incoming('Меня зовут Ирина');await w.tgSavePatient();
  assert.match(d.getElementById('tg-patient-error').textContent,/Карточка изменилась/);assert.equal(d.getElementById('tg-patient-modal').classList.contains('open'),true);
  assert.equal(d.getElementById('tg-pf-admin').value,'Новое значение','несохранённые данные остались в форме');
  assert.equal(d.getElementById('tg-chat-name').textContent,'Ирина','в заголовке всегда актуальное имя');
  w.tgClosePatient();w.tgEditPatient();assert.equal(d.getElementById('tg-pf-name').value,'Ирина','скрытое значение по-прежнему обновляется');d.getElementById('tg-pf-name').value='Проверено';d.getElementById('tg-pf-show-name').checked=true;await w.tgSavePatient();assert.equal(d.getElementById('tg-chat-name').textContent,'Проверено');
  assert.equal(d.getElementById('tg-patient-name-source').textContent,'Указано сотрудником');
  assert.equal(d.getElementById('tg-stage-count').textContent,'','пустой этап не выдаётся за продвижение');assert.equal(d.getElementById('tg-stage-indicator').style.display,'none');w.tgEditPatient();assert.equal(d.getElementById('tg-pf-stage').value,'','этап не выдумывается');assert.equal(d.getElementById('tg-pf-age').value,'');d.getElementById('tg-pf-age').value='35 лет';d.getElementById('tg-pf-gender').value='female';d.getElementById('tg-pf-stage').value='2';d.getElementById('tg-pf-bonuses').value='1500';d.getElementById('tg-pf-nps').value='9';d.getElementById('tg-pf-nospam').checked=true;d.getElementById('tg-pf-inclinic').checked=true;d.getElementById('tg-pf-plan').value='Тестовый план';d.getElementById('tg-pf-note').value='Тестовая заметка';d.getElementById('tg-pf-show-age').checked=true;d.getElementById('tg-pf-show-gender').checked=true;d.getElementById('tg-pf-show-stage').checked=true;d.getElementById('tg-pf-show-nps').checked=true;d.getElementById('tg-pf-show-inclinic').checked=true;d.getElementById('tg-pf-show-note').checked=false;await w.tgSavePatient();
  assert.equal(d.getElementById('tg-patient-age').textContent,'35 лет');
  assert.equal(d.getElementById('tg-stage-number').textContent,'2 · ');assert.equal(d.getElementById('tg-stage-count').textContent,'2 из 5');assert.equal(d.getElementById('tg-stage-fill').style.width,'40%');
  assert.equal(d.getElementById('tg-patient-bonuses').textContent,'1500 ₽');assert.equal(d.getElementById('tg-patient-nps').textContent,'NPS 9');
  assert.notEqual(d.getElementById('tg-patient-inclinic').closest('.profile-row').style.display,'none');assert.notEqual(d.getElementById('tg-patient-nps').closest('.profile-row').style.display,'none');assert.notEqual(d.getElementById('tg-patient-nospam').closest('.profile-row').style.display,'none');
  assert.equal(d.getElementById('tg-patient-edit-text'),null,'текстовая кнопка убрана');d.getElementById('tg-patient-edit').click();assert.equal(d.getElementById('tg-patient-modal').classList.contains('open'),true,'карандаш открывает карточку');w.tgClosePatient();assert.equal(d.getElementById('tg-patient-gender').textContent,'Женский');assert.equal(d.getElementById('tg-patient-stage').textContent,'Продажа плана лечения');assert.equal(d.getElementById('tg-patient-note').closest('.profile-row').style.display,'none');await w.tgRefresh(true);w.tgEditPatient();assert.equal(d.getElementById('tg-pf-bonuses').value,'1500');assert.equal(d.getElementById('tg-pf-nps').value,'9');assert.equal(d.getElementById('tg-pf-plan').value,'Тестовый план');assert.equal(d.getElementById('tg-pf-note').value,'Тестовая заметка');assert.equal(d.getElementById('tg-pf-show-note').checked,false);w.tgClosePatient();
  w.tgEditPatient();d.getElementById('tg-pf-show-inclinic').checked=false;d.getElementById('tg-pf-show-stage').checked=false;d.getElementById('tg-pf-nospam').checked=false;await w.tgSavePatient();assert.equal(d.getElementById('tg-patient-inclinic').closest('.profile-row').style.display,'none');assert.equal(d.getElementById('tg-patient-stage').closest('.profile-row').style.display,'none');assert.equal(d.getElementById('tg-patient-nospam').closest('.profile-row').style.display,'none');
  w.crmOpenPreferences();const namePref=d.querySelector('#crm-prefs-fields input[data-pref="name"]');namePref.checked=false;await w.crmSavePreferences();assert.equal(d.getElementById('tg-chat-name').textContent,'Проверено','личные настройки не скрывают имя в заголовке');assert.equal(d.getElementById('tg-patient-name-source').style.display,'none');
  w.tgEditPatient();d.getElementById('tg-pf-name').value='';d.getElementById('tg-pf-show-name').checked=false;await w.tgSavePatient();assert.equal(d.getElementById('tg-chat-name').textContent,'Telegram · 123','если ФИО не заполнено, показывается имя чата');assert.deepEqual(errors,[]);
});
