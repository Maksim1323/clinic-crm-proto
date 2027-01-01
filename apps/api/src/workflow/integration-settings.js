'use strict';
const crypto=require('node:crypto');
const {normalizeAddress}=require('../integrations/gmail');

const AAD=Buffer.from('cliniccrm-integration-settings-v1');
const KEY_RE=/^[a-f0-9]{64}$/i;
const PROVIDERS=new Set(['gemini','gigachat','openai']);
const CHANNELS=['telegram','vk','gmail','mailru','whatsapp'];
const AUTO_REPLY_ENABLED=true;
const SECRET_PATHS=[
 'ai.geminiApiKey','ai.gigachatAuthKey','ai.openaiApiKey',
 'channels.telegram.apiHash','channels.telegram.session',
 'channels.vk.accessToken','channels.vk.callbackSecret','channels.vk.confirmationToken',
 'channels.whatsapp.accessToken','channels.whatsapp.verifyToken','channels.whatsapp.appSecret',
 'channels.gmail.clientSecret','channels.gmail.refreshToken','channels.mailru.appPassword'
];
const aiSecretFields=['geminiApiKey','gigachatAuthKey','openaiApiKey'];
const channelSecretFields={
 telegram:['apiHash','session'],vk:['accessToken','callbackSecret','confirmationToken'],
 gmail:['clientSecret','refreshToken'],mailru:['appPassword'],whatsapp:['accessToken','verifyToken','appSecret']
};
const channelFields={
 telegram:['enabled','apiId','apiHash','session'],
 vk:['enabled','groupId','accessToken','callbackSecret','confirmationToken','apiVersion'],
 gmail:['enabled','address','clientId','clientSecret','refreshToken'],
 mailru:['enabled','address','appPassword'],
 whatsapp:['enabled','accessToken','phoneNumberId','verifyToken','appSecret','apiVersion']
};
const aiFields=['provider','autoReplyEnabled','geminiApiKey','geminiModel','gigachatAuthKey','gigachatModel','gigachatScope','openaiApiKey','openaiModel','openaiBaseUrl'];
const secretSet=new Set(SECRET_PATHS);
function keyFromEnv(value){return typeof value==='string'&&KEY_RE.test(value)?Buffer.from(value,'hex'):null;}
function encrypt(settings,key){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('integration_encryption_key_unavailable');
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(AAD);
 const data=Buffer.concat([cipher.update(JSON.stringify(settings),'utf8'),cipher.final()]);
 return {v:1,iv:iv.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),data:data.toString('base64url')};
}
function decrypt(box,key){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('integration_encryption_key_unavailable');
 if(!box||box.v!==1||typeof box.iv!=='string'||typeof box.tag!=='string'||typeof box.data!=='string')throw Error('integration_settings_invalid');
 try{
  const iv=Buffer.from(box.iv,'base64url'),tag=Buffer.from(box.tag,'base64url'),data=Buffer.from(box.data,'base64url');
  if(iv.length!==12||tag.length!==16||data.length>64*1024)throw Error('invalid_envelope');
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,iv);decipher.setAAD(AAD);decipher.setAuthTag(tag);
  const value=JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value)||!Number.isSafeInteger(value.version)||!value.ai||!value.channels)throw Error('invalid_payload');
  // Older encrypted records may contain autoReplyEnabled:false. Treat it as a
  // legacy field only; it must never disable the current runtime behavior.
  value.ai.autoReplyEnabled=AUTO_REPLY_ENABLED;
  return value;
 }catch(_){throw Error('integration_settings_invalid');}
}
function blank(){
 return {
  version:0,updatedAt:'',updatedBy:'',
  ai:{provider:'gemini',autoReplyEnabled:AUTO_REPLY_ENABLED,geminiApiKey:'',geminiModel:'gemini-2.5-flash',gigachatAuthKey:'',gigachatModel:'GigaChat',gigachatScope:'GIGACHAT_API_PERS',openaiApiKey:'',openaiModel:'',openaiBaseUrl:'https://api.openai.com/v1'},
  channels:{
   telegram:{enabled:false,apiId:'',apiHash:'',session:''},
   vk:{enabled:false,groupId:'',accessToken:'',callbackSecret:'',confirmationToken:'',apiVersion:'5.199'},
   gmail:{enabled:false,address:'',clientId:'',clientSecret:'',refreshToken:''},
   mailru:{enabled:false,address:'',appPassword:''},
   whatsapp:{enabled:false,accessToken:'',phoneNumberId:'',verifyToken:'',appSecret:'',apiVersion:'v23.0'}
  }
 };
}
function complete(id,c){
 if(!c)return false;
 if(id==='telegram')return /^\d{1,10}$/.test(String(c.apiId||''))&&Number(c.apiId)>0&&Number(c.apiId)<=2147483647&&/^[a-f0-9]{32}$/i.test(String(c.apiHash||''))&&/^1[A-Za-z0-9+/_=-]{20,8192}$/.test(String(c.session||''));
 if(id==='vk')return /^\d{1,15}$/.test(String(c.groupId||''))&&!!c.accessToken&&String(c.accessToken).length<=8192&&!!c.callbackSecret&&String(c.callbackSecret).length<=512&&!!c.confirmationToken&&String(c.confirmationToken).length<=512&&/^\d+\.\d+$/.test(String(c.apiVersion||''));
 if(id==='whatsapp')return !!c.accessToken&&String(c.accessToken).length<=8192&&/^\d{5,40}$/.test(String(c.phoneNumberId||''))&&!!c.verifyToken&&String(c.verifyToken).length<=512&&!!c.appSecret&&String(c.appSecret).length<=512&&/^v\d{1,3}\.\d+$/.test(String(c.apiVersion||''));
 if(id==='gmail')return !!normalizeAddress(c.address)&&!!c.clientId&&String(c.clientId).length<=512&&!!c.clientSecret&&String(c.clientSecret).length<=8192&&!!c.refreshToken&&String(c.refreshToken).length<=8192;
 if(id==='mailru')return !!normalizeAddress(c.address)&&!!c.appPassword&&String(c.appPassword).length<=8192;
 return false;
}
function aiReady(ai){
 const validModel=value=>typeof value==='string'&&value.length>0&&value.length<=160&&/^[A-Za-z0-9._:/-]+$/.test(value);
 if(ai.provider==='gemini')return !!ai.geminiApiKey&&String(ai.geminiApiKey).length<=8192&&/^[A-Za-z0-9._-]{1,80}$/.test(String(ai.geminiModel||''));
 if(ai.provider==='gigachat')return !!ai.gigachatAuthKey&&String(ai.gigachatAuthKey).length<=8192&&validModel(ai.gigachatModel)&&['GIGACHAT_API_PERS','GIGACHAT_API_B2B','GIGACHAT_API_CORP'].includes(ai.gigachatScope);
 if(ai.provider==='openai'){
  try{const url=new URL(ai.openaiBaseUrl);return !!ai.openaiApiKey&&String(ai.openaiApiKey).length<=8192&&validModel(ai.openaiModel)&&url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash;}
  catch(_){return false;}
 }
 return false;
}
function fromEnvironment(config){
 const value=blank();value.ai={
  provider:config.aiProvider,autoReplyEnabled:AUTO_REPLY_ENABLED,
  geminiApiKey:config.gemini||'',geminiModel:config.geminiModel||'gemini-2.5-flash',
  gigachatAuthKey:config.gigachatKey||'',gigachatModel:config.gigachatModel||'GigaChat',gigachatScope:config.gigachatScope||'GIGACHAT_API_PERS',
  openaiApiKey:config.openaiKey||'',openaiModel:config.openaiModel||'',openaiBaseUrl:config.openaiBaseUrl||'https://api.openai.com/v1'
 };
 value.channels={
  telegram:{enabled:false,apiId:String(config.telegramApiId||''),apiHash:config.telegramApiHash||'',session:config.telegramSession||''},
  vk:{enabled:false,groupId:String(config.vkGroupId||''),accessToken:config.vkAccessToken||'',callbackSecret:config.vkCallbackSecret||'',confirmationToken:config.vkConfirmationToken||'',apiVersion:config.vkApiVersion||'5.199'},
  gmail:{enabled:false,address:config.gmailAddress||'',clientId:config.gmailClientId||'',clientSecret:config.gmailClientSecret||'',refreshToken:config.gmailRefreshToken||''},
  mailru:{enabled:false,address:config.mailruAddress||'',appPassword:config.mailruAppPassword||''},
  whatsapp:{enabled:false,accessToken:config.whatsappAccessToken||'',phoneNumberId:String(config.whatsappPhoneNumberId||''),verifyToken:config.whatsappVerifyToken||'',appSecret:config.whatsappAppSecret||'',apiVersion:config.whatsappApiVersion||'v23.0'}
 };
 for(const id of CHANNELS)value.channels[id].enabled=complete(id,value.channels[id]);
 return value;
}
function getPath(value,path){return path.split('.').reduce((node,key)=>node?.[key],value);}
function setPath(value,path,content){const parts=path.split('.');let node=value;for(const key of parts.slice(0,-1))node=node[key];node[parts.at(-1)]=content;}
function mergeInput(current,input){
 const errors=[];
 if(!input||typeof input!=='object'||Array.isArray(input)||!input.ai||typeof input.ai!=='object'||Array.isArray(input.ai)||!input.channels||typeof input.channels!=='object'||Array.isArray(input.channels))return {errors:['Проверьте формат настроек интеграций.']};
 const next=structuredClone(current);next.ai.autoReplyEnabled=AUTO_REPLY_ENABLED;
 for(const field of aiFields){
  const value=input.ai[field];if(secretSet.has('ai.'+field)){if(value!==undefined&&typeof value!=='string')errors.push('Проверьте поле ключа ИИ.');else if(typeof value==='string'&&value.length){if(value.length>8192)errors.push('Слишком длинное значение секрета.');else next.ai[field]=value;}}
  else if(field==='autoReplyEnabled'){if(value===false)errors.push('Автоответ ИИ всегда включён и не может быть отключён.');else if(value!==undefined&&value!==true)errors.push('Некорректное значение режима автоответа.');next.ai.autoReplyEnabled=AUTO_REPLY_ENABLED;}
  else if(value!==undefined){if(typeof value!=='string'||value.length>1024)errors.push('Проверьте текстовые настройки ИИ.');else next.ai[field]=value.trim();}
 }
 for(const id of CHANNELS){const submitted=input.channels[id];if(!submitted||typeof submitted!=='object'||Array.isArray(submitted)){errors.push('Проверьте настройки каналов.');continue;}
  for(const field of channelFields[id]){
   const value=submitted[field],isSecret=secretSet.has(`channels.${id}.${field}`);
   if(isSecret){if(value!==undefined&&typeof value!=='string')errors.push('Проверьте поле секрета канала.');else if(typeof value==='string'&&value.length){if(value.length>8192)errors.push('Слишком длинное значение секрета.');else next.channels[id][field]=value.trim();}}
   else if(field==='enabled'){if(typeof value!=='boolean')errors.push('Проверьте переключатель канала.');else next.channels[id][field]=value;}
   else if(value!==undefined){if(typeof value!=='string'||value.length>1024)errors.push('Проверьте параметры канала.');else next.channels[id][field]=value.trim();}
  }
 }
 const clear=input.clearSecrets===undefined?[]:input.clearSecrets;
 if(!Array.isArray(clear)||clear.length>32||clear.some(item=>typeof item!=='string'||!secretSet.has(item)))errors.push('Список удаляемых секретов некорректен.');
 else for(const item of clear)setPath(next,item,'');
 for(const field of aiFields)if(!Object.hasOwn(next.ai,field))errors.push('Заполните все параметры ИИ.');
 for(const id of CHANNELS)if(channelFields[id].some(field=>!Object.hasOwn(next.channels[id],field)))errors.push('Заполните все параметры каналов.');
 if(!PROVIDERS.has(next.ai.provider))errors.push('Выберите поддерживаемого провайдера ИИ.');
 if(next.ai.provider==='gemini'&&!/^[A-Za-z0-9._-]{1,80}$/.test(next.ai.geminiModel))errors.push('Проверьте название модели Gemini.');
 if(next.ai.provider==='gigachat'&&(!/^[A-Za-z0-9._:/-]{1,160}$/.test(next.ai.gigachatModel)||!['GIGACHAT_API_PERS','GIGACHAT_API_B2B','GIGACHAT_API_CORP'].includes(next.ai.gigachatScope)))errors.push('Проверьте модель и область доступа GigaChat.');
 if(next.ai.provider==='openai'){
  if(!/^[A-Za-z0-9._:/-]{1,160}$/.test(next.ai.openaiModel))errors.push('Проверьте имя модели OpenAI.');
  try{const url=new URL(next.ai.openaiBaseUrl);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)errors.push('Для OpenAI укажите безопасный HTTPS-адрес без логина и токена в URL.');}catch(_){errors.push('Проверьте адрес OpenAI-compatible API.');}
 }
 for(const id of CHANNELS)if(next.channels[id].enabled&&!complete(id,next.channels[id]))errors.push('Для включаемого канала заполните все обязательные поля: '+({telegram:'Telegram MTProto',vk:'VK',gmail:'Gmail',mailru:'Mail.ru',whatsapp:'WhatsApp'})[id]+'.');
 if(errors.length)return {errors:[...new Set(errors)]};
 return {settings:next,errors:[]};
}
function publicSettings(settings,{encryptionReady,source}){
 const ai={...settings.ai,autoReplyEnabled:AUTO_REPLY_ENABLED};for(const field of aiSecretFields){ai[field+'Configured']=!!settings.ai[field];delete ai[field];}
 const channels={};for(const id of CHANNELS){channels[id]={...settings.channels[id],hasSecrets:{}};for(const field of channelSecretFields[id]){channels[id].hasSecrets[field]=!!settings.channels[id][field];delete channels[id][field];}}
 return {version:settings.version||0,updatedAt:settings.updatedAt||'',updatedBy:settings.updatedBy||'',source,encryptionReady:!!encryptionReady,ai,channels};
}
function toRuntimeConfig(settings){
 const ai=settings.ai,t=settings.channels.telegram,v=settings.channels.vk,w=settings.channels.whatsapp,g=settings.channels.gmail,m=settings.channels.mailru;
 return {autoEnabled:AUTO_REPLY_ENABLED,aiProvider:ai.provider,gemini:ai.geminiApiKey,geminiModel:ai.geminiModel,gigachatKey:ai.gigachatAuthKey,gigachatModel:ai.gigachatModel,gigachatScope:ai.gigachatScope,openaiKey:ai.openaiApiKey,openaiModel:ai.openaiModel,openaiBaseUrl:ai.openaiBaseUrl,
  telegramApiId:t.apiId,telegramApiHash:t.apiHash,telegramSession:t.session,
  vkGroupId:v.groupId,vkAccessToken:v.accessToken,vkCallbackSecret:v.callbackSecret,vkConfirmationToken:v.confirmationToken,vkApiVersion:v.apiVersion,
  whatsappAccessToken:w.accessToken,whatsappPhoneNumberId:w.phoneNumberId,whatsappVerifyToken:w.verifyToken,whatsappAppSecret:w.appSecret,whatsappApiVersion:w.apiVersion,
  gmailAddress:g.address,gmailClientId:g.clientId,gmailClientSecret:g.clientSecret,gmailRefreshToken:g.refreshToken,
  mailruAddress:m.address,mailruAppPassword:m.appPassword};
}
function changedCategories(before,after){
 const result=[];if(JSON.stringify({...before.ai,geminiApiKey:'',gigachatAuthKey:'',openaiApiKey:''})!==JSON.stringify({...after.ai,geminiApiKey:'',gigachatAuthKey:'',openaiApiKey:''})||aiSecretFields.some(field=>before.ai[field]!==after.ai[field]))result.push('ai');
 for(const id of CHANNELS){if(JSON.stringify({...before.channels[id],...Object.fromEntries(channelSecretFields[id].map(field=>[field,'']))})!==JSON.stringify({...after.channels[id],...Object.fromEntries(channelSecretFields[id].map(field=>[field,'']))})||channelSecretFields[id].some(field=>before.channels[id][field]!==after.channels[id][field]))result.push(id);}
 return result;
}
module.exports={CHANNELS,SECRET_PATHS,AUTO_REPLY_ENABLED,keyFromEnv,encrypt,decrypt,blank,complete,aiReady,fromEnvironment,mergeInput,publicSettings,toRuntimeConfig,changedCategories};
