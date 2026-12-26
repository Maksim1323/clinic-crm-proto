'use strict';
(() => {
 const el=id=>document.getElementById(id),root=el('crm-integrations-modal');
 let version=0,request=0,busy=false,clearSecrets=new Set(),saved=null,aiDraft=null;
 const aiProviders={
  gemini:{secretPath:'ai.geminiApiKey',secretField:'geminiApiKey',configuredField:'geminiApiKeyConfigured',secretLabel:'Gemini API key',modelField:'geminiModel',modelLabel:'Модель Gemini',modelMaxLength:80,modelPlaceholder:'gemini-2.5-flash',requirements:'Для Gemini укажите название модели. API key обязателен для автоответа.'},
  gigachat:{secretPath:'ai.gigachatAuthKey',secretField:'gigachatAuthKey',configuredField:'gigachatAuthKeyConfigured',secretLabel:'GigaChat Auth key',modelField:'gigachatModel',modelLabel:'Модель GigaChat',modelMaxLength:160,modelPlaceholder:'GigaChat',requirements:'Для GigaChat укажите модель и область доступа. Auth key обязателен для автоответа.'},
  openai:{secretPath:'ai.openaiApiKey',secretField:'openaiApiKey',configuredField:'openaiApiKeyConfigured',secretLabel:'API key',modelField:'openaiModel',modelLabel:'Модель OpenAI-compatible',modelMaxLength:160,modelPlaceholder:'gpt-4o-mini',requirements:'Для OpenAI-compatible API укажите модель и HTTPS-адрес. API key обязателен для автоответа.'}
 };
 const secretInputs={
  'channels.telegram.apiHash':'integration-telegram-hash','channels.telegram.session':'integration-telegram-session',
  'channels.vk.accessToken':'integration-vk-token','channels.vk.callbackSecret':'integration-vk-callback','channels.vk.confirmationToken':'integration-vk-confirm',
  'channels.whatsapp.accessToken':'integration-whatsapp-token','channels.whatsapp.verifyToken':'integration-whatsapp-verify','channels.whatsapp.appSecret':'integration-whatsapp-secret',
  'channels.gmail.clientSecret':'integration-gmail-secret','channels.gmail.refreshToken':'integration-gmail-refresh',
  'channels.mailru.appPassword':'integration-mailru-password'
 };
 const secretHints={
  'channels.telegram.apiHash':'integration-telegram-hash-hint','channels.telegram.session':'integration-telegram-session-hint',
  'channels.vk.accessToken':'integration-vk-token-hint','channels.vk.callbackSecret':'integration-vk-callback-hint','channels.vk.confirmationToken':'integration-vk-confirm-hint',
  'channels.whatsapp.accessToken':'integration-whatsapp-token-hint','channels.whatsapp.verifyToken':'integration-whatsapp-verify-hint','channels.whatsapp.appSecret':'integration-whatsapp-secret-hint',
  'channels.gmail.clientSecret':'integration-gmail-secret-hint','channels.gmail.refreshToken':'integration-gmail-refresh-hint','channels.mailru.appPassword':'integration-mailru-password-hint'
 };
 const set=(id,value)=>{const node=el(id);if(node)node.textContent=value||'';};
 function resetFields(){
  root.querySelectorAll('input,textarea,select').forEach(input=>{if(input.type==='checkbox')input.checked=false;else input.value='';});
  document.querySelectorAll('[data-clear-secret]').forEach(button=>{button.dataset.clearing='false';button.setAttribute('aria-pressed','false');button.textContent='Удалить сохранённое значение';});
  Object.values(secretHints).forEach(setId=>set(setId,''));set('integration-ai-key-hint','');
  el('integration-ai-scope-field').hidden=true;el('integration-ai-base-url-field').hidden=true;
  el('integration-ai-key-label').textContent='API key';el('integration-ai-model-label').textContent='Модель ИИ';
  clearSecrets.clear();aiDraft=null;el('integration-confirm-connections').checked=false;el('integration-confirm-ai').checked=false;
 }
 function secretState(data){
  for(const [path,id] of Object.entries(secretInputs)){
   const parts=path.split('.'),has=!!data.channels[parts[1]]?.hasSecrets?.[parts[2]];
   const input=el(id);input.value='';
   const hint=el(secretHints[path]);if(hint)hint.textContent=has?'Сохранено. Введите новое значение для замены или оставьте поле пустым.':'Не задано.';
   const clear=document.querySelector(`[data-clear-secret="${path}"]`);if(clear){clear.disabled=!has;clear.dataset.clearing='false';clear.setAttribute('aria-pressed','false');clear.textContent='Удалить сохранённое значение';}
  }
 }
 function makeAiDraft(ai){
  return {provider:ai.provider,autoReplyEnabled:!!ai.autoReplyEnabled,
   geminiApiKey:'',geminiApiKeyConfigured:!!ai.geminiApiKeyConfigured,geminiModel:ai.geminiModel||'gemini-2.5-flash',
   gigachatAuthKey:'',gigachatAuthKeyConfigured:!!ai.gigachatAuthKeyConfigured,gigachatModel:ai.gigachatModel||'GigaChat',gigachatScope:ai.gigachatScope||'GIGACHAT_API_PERS',
   openaiApiKey:'',openaiApiKeyConfigured:!!ai.openaiApiKeyConfigured,openaiModel:ai.openaiModel||'',openaiBaseUrl:ai.openaiBaseUrl||'https://api.openai.com/v1'};
 }
 function captureAiProvider(){
  if(!aiDraft)return;
  const provider=aiProviders[aiDraft.provider];if(!provider)return;
  aiDraft[provider.secretField]=el('integration-ai-key').value;
  aiDraft[provider.modelField]=el('integration-ai-model').value;
  aiDraft.autoReplyEnabled=el('integration-ai-auto').checked;
  if(aiDraft.provider==='gigachat')aiDraft.gigachatScope=el('integration-giga-scope').value;
  if(aiDraft.provider==='openai')aiDraft.openaiBaseUrl=el('integration-openai-url').value;
 }
 function updateAiSecretState(){
  if(!aiDraft)return;
  const provider=aiProviders[aiDraft.provider],input=el('integration-ai-key'),button=el('integration-ai-key-clear'),hint=el('integration-ai-key-hint');
  const configured=!!aiDraft[provider.configuredField],typed=!!aiDraft[provider.secretField],clearing=clearSecrets.has(provider.secretPath);
  button.dataset.clearSecret=provider.secretPath;button.disabled=!configured;button.dataset.clearing=String(clearing);button.setAttribute('aria-pressed',String(clearing));
  button.textContent=clearing?'Значение будет удалено':'Удалить сохранённый ключ';
  hint.textContent=typed?'Новое значение будет сохранено.':clearing?'Сохранённое значение будет удалено при сохранении.':configured?'Сохранено. Введите новое значение для замены или оставьте поле пустым.':'Не задано.';
 }
 function renderAiProvider(providerId){
  if(!aiDraft)return;
  const id=aiProviders[providerId]?providerId:'gemini',provider=aiProviders[id];aiDraft.provider=id;el('integration-ai-provider').value=id;
  el('integration-ai-key-label').textContent=provider.secretLabel;el('integration-ai-model-label').textContent=provider.modelLabel;
  const key=el('integration-ai-key'),model=el('integration-ai-model');key.value=aiDraft[provider.secretField]||'';model.value=aiDraft[provider.modelField]||'';model.maxLength=provider.modelMaxLength;model.placeholder=provider.modelPlaceholder;
  el('integration-ai-scope-field').hidden=id!=='gigachat';el('integration-giga-scope').value=aiDraft.gigachatScope;
  el('integration-ai-base-url-field').hidden=id!=='openai';el('integration-openai-url').value=aiDraft.openaiBaseUrl;
  set('integration-ai-requirements',provider.requirements);updateAiSecretState();
 }
 function fill(data){
  saved=data;version=data.version;clearSecrets.clear();
  aiDraft=makeAiDraft(data.ai);el('integration-ai-provider').value=aiDraft.provider;el('integration-ai-auto').checked=aiDraft.autoReplyEnabled;renderAiProvider(aiDraft.provider);
  const c=data.channels;
  el('integration-telegram-enabled').checked=c.telegram.enabled;el('integration-telegram-id').value=c.telegram.apiId;
  el('integration-vk-enabled').checked=c.vk.enabled;el('integration-vk-group').value=c.vk.groupId;el('integration-vk-version').value=c.vk.apiVersion;
  el('integration-whatsapp-enabled').checked=c.whatsapp.enabled;el('integration-whatsapp-phone').value=c.whatsapp.phoneNumberId;el('integration-whatsapp-version').value=c.whatsapp.apiVersion;
  el('integration-gmail-enabled').checked=c.gmail.enabled;el('integration-gmail-address').value=c.gmail.address;el('integration-gmail-client').value=c.gmail.clientId;
  el('integration-mailru-enabled').checked=c.mailru.enabled;el('integration-mailru-address').value=c.mailru.address;
  secretState(data);
  el('integration-save').disabled=busy||!data.encryptionReady;
  if(!data.encryptionReady){set('integration-key-status','Для защищённого сохранения владелец сервиса должен один раз задать в Render INTEGRATION_SECRETS_KEY из 64 шестнадцатеричных символов и перезапустить Web Service. DATABASE_URL — отдельная инфраструктурная настройка PostgreSQL.');}
  else set('integration-key-status',data.source==='crm'?'Секреты хранятся в зашифрованном виде в CRM. Секретные поля скрыты.':data.source==='restore-drill'?'Интеграции отключены для изолированной тренировки восстановления. Сохраните проверенные настройки в CRM, чтобы включить их.':'Сейчас используются настройки окружения. После первого сохранения настройки будут храниться в CRM в зашифрованном виде.');
  set('integration-result','Версия настроек: '+version+'.');set('integration-error','');
 }
 function inputSettings(){
  captureAiProvider();
  const ai={provider:aiDraft.provider,autoReplyEnabled:el('integration-ai-auto').checked,
   geminiApiKey:aiDraft.geminiApiKey,geminiModel:aiDraft.geminiModel,
   gigachatAuthKey:aiDraft.gigachatAuthKey,gigachatModel:aiDraft.gigachatModel,gigachatScope:aiDraft.gigachatScope,
   openaiApiKey:aiDraft.openaiApiKey,openaiModel:aiDraft.openaiModel,openaiBaseUrl:aiDraft.openaiBaseUrl};
  const channels={
   telegram:{enabled:el('integration-telegram-enabled').checked,apiId:el('integration-telegram-id').value,apiHash:el('integration-telegram-hash').value,session:el('integration-telegram-session').value},
   vk:{enabled:el('integration-vk-enabled').checked,groupId:el('integration-vk-group').value,accessToken:el('integration-vk-token').value,callbackSecret:el('integration-vk-callback').value,confirmationToken:el('integration-vk-confirm').value,apiVersion:el('integration-vk-version').value},
   whatsapp:{enabled:el('integration-whatsapp-enabled').checked,accessToken:el('integration-whatsapp-token').value,phoneNumberId:el('integration-whatsapp-phone').value,verifyToken:el('integration-whatsapp-verify').value,appSecret:el('integration-whatsapp-secret').value,apiVersion:el('integration-whatsapp-version').value},
   gmail:{enabled:el('integration-gmail-enabled').checked,address:el('integration-gmail-address').value,clientId:el('integration-gmail-client').value,clientSecret:el('integration-gmail-secret').value,refreshToken:el('integration-gmail-refresh').value},
   mailru:{enabled:el('integration-mailru-enabled').checked,address:el('integration-mailru-address').value,appPassword:el('integration-mailru-password').value}
  };
  return {ai,channels,clearSecrets:[...clearSecrets]};
 }
 el('integration-ai-provider').addEventListener('change',()=>{captureAiProvider();renderAiProvider(el('integration-ai-provider').value);});
 el('integration-ai-key').addEventListener('input',()=>{
  if(!aiDraft)return;const provider=aiProviders[aiDraft.provider],value=el('integration-ai-key').value;aiDraft[provider.secretField]=value;if(value)clearSecrets.delete(provider.secretPath);updateAiSecretState();
 });
 document.querySelectorAll('[data-clear-secret]').forEach(button=>button.addEventListener('click',()=>{
  if(button.disabled||busy)return;const path=button.dataset.clearSecret,clearing=button.dataset.clearing!=='true';button.dataset.clearing=String(clearing);button.setAttribute('aria-pressed',String(clearing));
  if(path.startsWith('ai.')&&aiDraft){const provider=aiProviders[aiDraft.provider];if(clearing){clearSecrets.add(path);aiDraft[provider.secretField]='';el('integration-ai-key').value='';}else clearSecrets.delete(path);updateAiSecretState();return;}
  button.textContent=clearing?'Значение будет удалено':'Не удалять значение';if(clearing)clearSecrets.add(path);else clearSecrets.delete(path);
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
