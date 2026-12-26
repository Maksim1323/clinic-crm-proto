'use strict';
(() => {
 const el=id=>document.getElementById(id),root=el('crm-integrations-modal');
 let version=0,request=0,busy=false,clearSecrets=new Set(),saved=null;
 const secretInputs={
  'ai.geminiApiKey':'integration-gemini-key','ai.gigachatAuthKey':'integration-giga-key','ai.openaiApiKey':'integration-openai-key',
  'channels.telegram.apiHash':'integration-telegram-hash','channels.telegram.session':'integration-telegram-session',
  'channels.vk.accessToken':'integration-vk-token','channels.vk.callbackSecret':'integration-vk-callback','channels.vk.confirmationToken':'integration-vk-confirm',
  'channels.whatsapp.accessToken':'integration-whatsapp-token','channels.whatsapp.verifyToken':'integration-whatsapp-verify','channels.whatsapp.appSecret':'integration-whatsapp-secret',
  'channels.gmail.clientSecret':'integration-gmail-secret','channels.gmail.refreshToken':'integration-gmail-refresh',
  'channels.mailru.appPassword':'integration-mailru-password'
 };
 const secretHints={
  'ai.geminiApiKey':'integration-gemini-key-hint','ai.gigachatAuthKey':'integration-giga-key-hint','ai.openaiApiKey':'integration-openai-key-hint',
  'channels.telegram.apiHash':'integration-telegram-hash-hint','channels.telegram.session':'integration-telegram-session-hint',
  'channels.vk.accessToken':'integration-vk-token-hint','channels.vk.callbackSecret':'integration-vk-callback-hint','channels.vk.confirmationToken':'integration-vk-confirm-hint',
  'channels.whatsapp.accessToken':'integration-whatsapp-token-hint','channels.whatsapp.verifyToken':'integration-whatsapp-verify-hint','channels.whatsapp.appSecret':'integration-whatsapp-secret-hint',
  'channels.gmail.clientSecret':'integration-gmail-secret-hint','channels.gmail.refreshToken':'integration-gmail-refresh-hint','channels.mailru.appPassword':'integration-mailru-password-hint'
 };
 const set=(id,value)=>{const node=el(id);if(node)node.textContent=value||'';};
 function resetFields(){
  root.querySelectorAll('input,textarea,select').forEach(input=>{if(input.type==='checkbox')input.checked=false;else input.value='';});
  document.querySelectorAll('[data-clear-secret]').forEach(button=>{button.dataset.clearing='false';button.setAttribute('aria-pressed','false');button.textContent='Удалить сохранённое значение';});
  Object.values(secretHints).forEach(setId=>set(setId,''));clearSecrets.clear();el('integration-confirm-connections').checked=false;el('integration-confirm-ai').checked=false;
 }
 function secretState(data){
  for(const [path,id] of Object.entries(secretInputs)){
   const parts=path.split('.'),has=parts[0]==='ai'?!!data.ai[parts[1]+'Configured']:!!data.channels[parts[1]]?.hasSecrets?.[parts[2]];
   const input=el(id);input.value='';
   const hint=el(secretHints[path]);if(hint)hint.textContent=has?'Сохранено. Введите новое значение для замены или оставьте поле пустым.':'Не задано.';
   const clear=document.querySelector(`[data-clear-secret="${path}"]`);if(clear){clear.disabled=!has;clear.dataset.clearing='false';clear.setAttribute('aria-pressed','false');clear.textContent='Удалить сохранённое значение';}
  }
 }
 function fill(data){
  saved=data;version=data.version;
  el('integration-ai-provider').value=data.ai.provider;el('integration-ai-auto').checked=data.ai.autoReplyEnabled;
  el('integration-gemini-model').value=data.ai.geminiModel;el('integration-giga-model').value=data.ai.gigachatModel;el('integration-giga-scope').value=data.ai.gigachatScope;el('integration-openai-model').value=data.ai.openaiModel;el('integration-openai-url').value=data.ai.openaiBaseUrl;
  const c=data.channels;
  el('integration-telegram-enabled').checked=c.telegram.enabled;el('integration-telegram-id').value=c.telegram.apiId;
  el('integration-vk-enabled').checked=c.vk.enabled;el('integration-vk-group').value=c.vk.groupId;el('integration-vk-version').value=c.vk.apiVersion;
  el('integration-whatsapp-enabled').checked=c.whatsapp.enabled;el('integration-whatsapp-phone').value=c.whatsapp.phoneNumberId;el('integration-whatsapp-version').value=c.whatsapp.apiVersion;
  el('integration-gmail-enabled').checked=c.gmail.enabled;el('integration-gmail-address').value=c.gmail.address;el('integration-gmail-client').value=c.gmail.clientId;
  el('integration-mailru-enabled').checked=c.mailru.enabled;el('integration-mailru-address').value=c.mailru.address;
  secretState(data);clearSecrets.clear();
  el('integration-save').disabled=busy||!data.encryptionReady;
  if(!data.encryptionReady){set('integration-key-status','Для защищённого сохранения владелец сервиса должен один раз задать в Render INTEGRATION_SECRETS_KEY из 64 шестнадцатеричных символов и перезапустить Web Service. DATABASE_URL — отдельная инфраструктурная настройка PostgreSQL.');}
  else set('integration-key-status',data.source==='crm'?'Секреты хранятся в зашифрованном виде в CRM. Секретные поля скрыты.':data.source==='restore-drill'?'Интеграции отключены для изолированной тренировки восстановления. Сохраните проверенные настройки в CRM, чтобы включить их.':'Сейчас используются настройки окружения. После первого сохранения настройки будут храниться в CRM в зашифрованном виде.');
  set('integration-result','Версия настроек: '+version+'.');set('integration-error','');
 }
 function inputSettings(){
  const ai={provider:el('integration-ai-provider').value,autoReplyEnabled:el('integration-ai-auto').checked,
   geminiApiKey:el('integration-gemini-key').value,geminiModel:el('integration-gemini-model').value,
   gigachatAuthKey:el('integration-giga-key').value,gigachatModel:el('integration-giga-model').value,gigachatScope:el('integration-giga-scope').value,
   openaiApiKey:el('integration-openai-key').value,openaiModel:el('integration-openai-model').value,openaiBaseUrl:el('integration-openai-url').value};
  const channels={
   telegram:{enabled:el('integration-telegram-enabled').checked,apiId:el('integration-telegram-id').value,apiHash:el('integration-telegram-hash').value,session:el('integration-telegram-session').value},
   vk:{enabled:el('integration-vk-enabled').checked,groupId:el('integration-vk-group').value,accessToken:el('integration-vk-token').value,callbackSecret:el('integration-vk-callback').value,confirmationToken:el('integration-vk-confirm').value,apiVersion:el('integration-vk-version').value},
   whatsapp:{enabled:el('integration-whatsapp-enabled').checked,accessToken:el('integration-whatsapp-token').value,phoneNumberId:el('integration-whatsapp-phone').value,verifyToken:el('integration-whatsapp-verify').value,appSecret:el('integration-whatsapp-secret').value,apiVersion:el('integration-whatsapp-version').value},
   gmail:{enabled:el('integration-gmail-enabled').checked,address:el('integration-gmail-address').value,clientId:el('integration-gmail-client').value,clientSecret:el('integration-gmail-secret').value,refreshToken:el('integration-gmail-refresh').value},
   mailru:{enabled:el('integration-mailru-enabled').checked,address:el('integration-mailru-address').value,appPassword:el('integration-mailru-password').value}
  };
  return {ai,channels,clearSecrets:[...clearSecrets]};
 }
 document.querySelectorAll('[data-clear-secret]').forEach(button=>button.addEventListener('click',()=>{
  if(button.disabled||busy)return;const path=button.dataset.clearSecret,clearing=button.dataset.clearing!=='true';button.dataset.clearing=String(clearing);button.setAttribute('aria-pressed',String(clearing));button.textContent=clearing?'Значение будет удалено':'Не удалять значение';if(clearing)clearSecrets.add(path);else clearSecrets.delete(path);
 }));
 window.crmOpenIntegrations=async function(){
  if(window.crmUser?.role!=='manager'){return;}
  const id=++request;busy=true;resetFields();el('integration-save').disabled=true;set('integration-error','');set('integration-result','Загрузка…');root.classList.add('open');
  try{const data=await window.crmApi('/api/manage/integrations');if(id!==request)return;fill(data.current);}
  catch(e){if(id===request){set('integration-result','');set('integration-error',e.message);}}
  finally{if(id===request){busy=false;el('integration-save').disabled=!saved?.encryptionReady;}}
 };
 window.crmSaveIntegrations=async function(){
  if(busy||window.crmUser?.role!=='manager'||!saved?.encryptionReady)return;
  const id=++request,button=el('integration-save'),confirmConnections=el('integration-confirm-connections').checked,confirmAutoReply=el('integration-confirm-ai').checked;
  busy=true;button.disabled=true;set('integration-error','');set('integration-result','Сохраняем…');
  try{
   const result=await window.crmApi('/api/manage/integrations','PUT',{expectedVersion:version,settings:inputSettings(),confirmExternalConnections:confirmConnections,confirmAutoReply});
   if(id!==request)return;resetFields();fill(result.current);if(window.crmRefreshChannelStatus)await window.crmRefreshChannelStatus();set('integration-result','Настройки сохранены. Состояние подключений обновится после проверки каналов.');await window.crmSaved(button);
  }catch(e){if(id===request){set('integration-result','');set('integration-error',e.message);}}
  finally{if(id===request){busy=false;button.disabled=!saved?.encryptionReady;}}
 };
 window.crmCloseIntegrations=function(){++request;busy=false;root.classList.remove('open');resetFields();saved=null;version=0;set('integration-error','');set('integration-result','');};
 window.crmIntegrationsReset=function(){window.crmCloseIntegrations();};
 document.addEventListener('keydown',event=>{if(event.key==='Escape'&&root.classList.contains('open'))window.crmCloseIntegrations();});
})();
