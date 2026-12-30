'use strict';
const crypto=require('node:crypto');
const ORG=/^org_[a-f0-9]{32}$/;
const BOT=/^[0-9]{5,15}$/;
const TOKEN=/^([0-9]{5,15}):[A-Za-z0-9_-]{20,128}$/;
const ROUTE=/^[A-Za-z0-9_-]{43}$/;
const SECRET=/^[A-Za-z0-9_-]{1,256}$/;
function aad(org,bot,revision){
 if(!ORG.test(org)||!BOT.test(bot)||!Number.isSafeInteger(revision)||revision<1)throw Error('invalid_bot_binding');
 return Buffer.from(JSON.stringify(['crm-tenant-bot-token-v1',org,bot,revision]));
}
function webhookAad(org,bot,revision,route){
 if(!ORG.test(org)||!BOT.test(bot)||!Number.isSafeInteger(revision)||revision<1||!ROUTE.test(route))throw Error('invalid_bot_binding');
 return Buffer.from(JSON.stringify(['crm-tenant-bot-webhook-secret-v1',org,bot,revision,route]));
}
function keyFromEnv(value){
 if(typeof value!=='string'||!/^[a-fA-F0-9]{64}$/.test(value))throw Error('bot_encryption_key_required');
 const key=Buffer.from(value,'hex');if(key.every(b=>b===key[0]))throw Error('bot_encryption_key_required');return key;
}
function encrypt(key,binding,value){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('bot_encryption_key_required');
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(binding);
 const ciphertext=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return {version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
}
function seal(key,org,bot,revision,token){
 const binding=aad(org,bot,revision),match=typeof token==='string'&&TOKEN.exec(token);if(!match||match[1]!==bot)throw Error('invalid_bot_token');
 return encrypt(key,binding,token);
}
function sealWebhookSecret(key,org,bot,revision,route,secret){
 if(typeof secret!=='string'||!SECRET.test(secret))throw Error('invalid_webhook_secret');
 return encrypt(key,webhookAad(org,bot,revision,route),secret);
}
function decode(value,minimum,maximum){
 if(typeof value!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))throw Error('invalid');
 const buffer=Buffer.from(value,'base64');if(buffer.length<minimum||buffer.length>maximum||buffer.toString('base64')!==value)throw Error('invalid');return buffer;
}
function decrypt(key,binding,box,minimum,maximum){
 if(!Buffer.isBuffer(key)||key.length!==32||!box||box.version!==1||Object.keys(box).sort().join(',')!=='ciphertext,iv,tag,version')throw Error();
 const iv=decode(box.iv,12,12),tag=decode(box.tag,16,16),data=decode(box.ciphertext,minimum,maximum),cipher=crypto.createDecipheriv('aes-256-gcm',key,iv);
 cipher.setAAD(binding);cipher.setAuthTag(tag);return Buffer.concat([cipher.update(data),cipher.final()]).toString('utf8');
}
function unseal(key,org,bot,revision,box){
 try{const token=decrypt(key,aad(org,bot,revision),box,26,144),match=TOKEN.exec(token);if(!match||match[1]!==bot)throw Error();return token;}
 catch(_){throw Error('bot_credentials_unavailable');}
}
function unsealWebhookSecret(key,org,bot,revision,route,box){
 try{const secret=decrypt(key,webhookAad(org,bot,revision,route),box,1,256);if(!SECRET.test(secret))throw Error();return secret;}
 catch(_){throw Error('bot_credentials_unavailable');}
}
function hashWebhookSecret(secret){return crypto.createHash('sha256').update(secret,'utf8').digest('hex');}
module.exports={keyFromEnv,seal,unseal,sealWebhookSecret,unsealWebhookSecret,hashWebhookSecret};
