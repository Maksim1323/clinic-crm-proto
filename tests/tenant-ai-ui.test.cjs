'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {JSDOM}=require('jsdom');
const integrationSettings=require('../src/workflow/integration-settings');

test('tenant integration UI hides unsupported channels, clears them from payload, and asks before reconciliation',async()=>{
 const dom=new JSDOM(fs.readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8'),{runScripts:'outside-only',pretendToBeVisual:true});
 const {window}=dom,document=window.document,calls=[];let jobs=[{id:'job_unknown',chatId:'42',status:'unknown',reason:'Сверьте Telegram',canReconcile:true,canRetry:true}],confirmText='';
 const current=integrationSettings.publicSettings(integrationSettings.blank(),{encryptionReady:true,source:'tenant'});current.ai.provider='gemini';current.ai.geminiModel='gemini-2.5-flash';
 window.crmUser={role:'manager'};window.confirm=message=>{confirmText=message;return true;};window.crmSaved=async()=>{};
 window.crmApi=async(path,method='GET',data)=>{
  calls.push({path,method,data});
  if(path==='/api/manage/integrations'&&method==='GET')return {current};
  if(path==='/api/manage/integrations'&&method==='PUT')return {current:{...current,version:1}};
  if(path==='/api/manage/ai-jobs'&&method==='GET')return {items:jobs};
  if(path==='/api/manage/ai-jobs/job_unknown/reconcile'&&method==='POST'){jobs=[];return {ok:true,status:'queued'};}
  throw Error('unexpected_ui_api_call');
 };
 window.eval(fs.readFileSync(require('node:path').join(__dirname,'../js/integration-settings-ui.js'),'utf8'));
 try{
  await window.crmOpenIntegrations();assert.equal(document.getElementById('integration-error').textContent,'');
  assert.equal(document.querySelectorAll('[data-integration-channel]').length,5);assert([...document.querySelectorAll('[data-integration-channel]')].every(node=>node.hidden));
  assert.equal(document.getElementById('integration-tenant-note').hidden,false);assert.equal(document.getElementById('integration-ai-jobs').hidden,false);
  assert.equal(document.querySelectorAll('[data-tenant-ai-outcome="sent"]').length,1);assert.equal(document.querySelectorAll('[data-tenant-ai-outcome="not_sent"]').length,1);
  await window.crmSaveIntegrations();const put=calls.find(call=>call.path==='/api/manage/integrations'&&call.method==='PUT');assert(put);
  assert(Object.values(put.data.settings.channels).every(channel=>Object.entries(channel).every(([key,value])=>key==='enabled'?value===false:value==='')));assert.equal(Array.from(put.data.settings.clearSecrets).length,0);
  const retry=document.querySelector('[data-tenant-ai-outcome="not_sent"]');retry.click();await new Promise(resolve=>setTimeout(resolve,0));
  const reconcile=calls.find(call=>call.path.endsWith('/reconcile'));assert(reconcile);assert.equal(reconcile.data.outcome,'not_sent');assert.equal(reconcile.data.confirmNotSent,true);assert.match(confirmText,/точно нет в Telegram/);assert.match(confirmText,/CRM повторит отправку/);
  assert.match(document.getElementById('integration-ai-jobs-list').textContent,/Нет отправок/);assert.equal(document.getElementById('integration-error').textContent,'');
 }finally{window.close();}
});
