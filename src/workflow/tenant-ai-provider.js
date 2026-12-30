'use strict';
const crypto=require('node:crypto');
const net=require('node:net');
const ORG=/^org_[a-f0-9]{32}$/;
const PROVIDERS=new Set(['gemini','gigachat','openai']);
const GIGACHAT_SCOPES=new Set(['GIGACHAT_API_PERS','GIGACHAT_API_B2B','GIGACHAT_API_CORP']);
const VALID_MODEL=/^[A-Za-z0-9._:/-]{1,160}$/;
const KEYS=['version','provider','apiKey','model','baseUrl','scope','updatedAt','updatedBy'];
function aad(organizationId){
 if(!ORG.test(organizationId))throw Error('invalid_tenant_ai_binding');
 return Buffer.from(JSON.stringify(['cliniccrm-tenant-ai-provider-v1',organizationId]));
}
function assertKey(key){if(!Buffer.isBuffer(key)||key.length!==32)throw Error('tenant_ai_encryption_key_unavailable');}
function publicHostname(hostname){
 const host=String(hostname||'').toLowerCase().replace(/\.$/,'');
 if(!host||net.isIP(host)||host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||host.endsWith('.test')||host.endsWith('.invalid')||host.endsWith('.example'))return false;
 if(host.length>253||!host.includes('.'))return false;
 return host.split('.').every(label=>label.length>0&&label.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}
function validBaseUrl(value){
 let url;try{url=new URL(value);}catch(_){return false;}
 return url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&publicHostname(url.hostname);
}
function validate(settings,{allowEmptyKey=false}={}){
 if(!settings||typeof settings!=='object'||Array.isArray(settings)||Object.keys(settings).sort().join(',')!==KEYS.slice().sort().join(',')||!PROVIDERS.has(settings.provider)||!Number.isSafeInteger(settings.version)||settings.version<1)throw Error('tenant_ai_settings_invalid');
 if(typeof settings.apiKey!=='string'||settings.apiKey.length>8192||/[\u0000-\u001f\u007f]/.test(settings.apiKey)||(!allowEmptyKey&&!settings.apiKey.trim()))throw Error('tenant_ai_settings_invalid');
 if(typeof settings.model!=='string'||settings.model.length>160)throw Error('tenant_ai_settings_invalid');
 if(settings.provider==='gemini'&&!/^[A-Za-z0-9._-]{1,80}$/.test(settings.model))throw Error('tenant_ai_settings_invalid');
 if(settings.provider!=='gemini'&&!VALID_MODEL.test(settings.model))throw Error('tenant_ai_settings_invalid');
 if(settings.provider==='gigachat'&&!GIGACHAT_SCOPES.has(settings.scope))throw Error('tenant_ai_settings_invalid');
 if(settings.provider==='openai'&&(typeof settings.baseUrl!=='string'||!validBaseUrl(settings.baseUrl)))throw Error('tenant_ai_settings_invalid');
 if(typeof settings.baseUrl!=='string'||settings.baseUrl.length>500||typeof settings.scope!=='string'||settings.scope.length>50)throw Error('tenant_ai_settings_invalid');
 if(typeof settings.updatedAt!=='string'||settings.updatedAt.length>40||typeof settings.updatedBy!=='string'||settings.updatedBy.length>100)throw Error('tenant_ai_settings_invalid');
 return settings;
}
function seal(key,organizationId,settings){
 assertKey(key);validate(settings,{allowEmptyKey:true});const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad(organizationId));
 const data=Buffer.concat([cipher.update(JSON.stringify(settings),'utf8'),cipher.final()]);
 return {version:1,iv:iv.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),data:data.toString('base64url')};
}
function open(key,organizationId,box){
 try{
  assertKey(key);if(!box||box.version!==1||Object.keys(box).sort().join(',')!=='data,iv,tag,version')throw Error();
  const iv=Buffer.from(box.iv,'base64url'),tag=Buffer.from(box.tag,'base64url'),data=Buffer.from(box.data,'base64url');
  if(iv.length!==12||tag.length!==16||data.length>16*1024||iv.toString('base64url')!==box.iv||tag.toString('base64url')!==box.tag||data.toString('base64url')!==box.data)throw Error();
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,iv);decipher.setAAD(aad(organizationId));decipher.setAuthTag(tag);
  const value=JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8'));return validate(value,{allowEmptyKey:true});
 }catch(_){throw Error('tenant_ai_credentials_unavailable');}
}
function merge(current,input,userName){
 const allowed=['provider','apiKey','model','baseUrl','scope','clearApiKey'];
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!allowed.includes(key))||!PROVIDERS.has(input.provider)||typeof input.model!=='string'||('apiKey'in input&&typeof input.apiKey!=='string')||('baseUrl'in input&&typeof input.baseUrl!=='string')||('scope'in input&&typeof input.scope!=='string')||('clearApiKey'in input&&typeof input.clearApiKey!=='boolean'))throw Error('tenant_ai_settings_invalid');
 if(current)validate(current,{allowEmptyKey:true});
 const sameProvider=current?.provider===input.provider;
 let apiKey=sameProvider?current.apiKey:'';
 if(typeof input.apiKey==='string'&&input.apiKey.length){if(input.apiKey.length>8192)throw Error('tenant_ai_settings_invalid');apiKey=input.apiKey.trim();}
 if(input.clearApiKey===true)apiKey='';
 if(!apiKey&&input.clearApiKey!==true)throw Error('tenant_ai_api_key_required');
 const next={version:(current?.version||0)+1,provider:input.provider,apiKey,model:input.model.trim(),baseUrl:input.baseUrl===undefined?(sameProvider?current.baseUrl:'https://api.openai.com/v1'):input.baseUrl.trim(),scope:input.scope===undefined?(sameProvider?current.scope:'GIGACHAT_API_PERS'):input.scope.trim(),updatedAt:new Date().toISOString(),updatedBy:String(userName||'').slice(0,100)};
 return validate(next,{allowEmptyKey:true});
}
function publicView(settings){
 if(!settings)return {configured:false,provider:'',model:'',baseUrl:'',scope:'',version:0,updatedAt:'',apiKeyConfigured:false};
 validate(settings,{allowEmptyKey:true});return {configured:!!settings.apiKey,provider:settings.provider,model:settings.model,baseUrl:settings.provider==='openai'?settings.baseUrl:'',scope:settings.provider==='gigachat'?settings.scope:'',version:settings.version,updatedAt:settings.updatedAt,apiKeyConfigured:!!settings.apiKey};
}
function toRuntimeConfig(settings,aiTimeoutMs){
 validate(settings);return {aiProvider:settings.provider,aiTimeoutMs,gemini:settings.provider==='gemini'?settings.apiKey:'',geminiModel:settings.provider==='gemini'?settings.model:'gemini-2.5-flash',gigachatKey:settings.provider==='gigachat'?settings.apiKey:'',gigachatModel:settings.provider==='gigachat'?settings.model:'GigaChat',gigachatScope:settings.provider==='gigachat'?settings.scope:'GIGACHAT_API_PERS',openaiKey:settings.provider==='openai'?settings.apiKey:'',openaiModel:settings.provider==='openai'?settings.model:'',openaiBaseUrl:settings.provider==='openai'?settings.baseUrl:'https://api.openai.com/v1'};
}
module.exports={PROVIDERS,aad,validate,publicHostname,validBaseUrl,seal,open,merge,publicView,toRuntimeConfig};
