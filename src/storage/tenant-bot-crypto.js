'use strict';
const crypto=require('node:crypto');
const ORG=/^org_[a-f0-9]{32}$/;
const BOT=/^[0-9]{5,15}$/;
const TOKEN=/^([0-9]{5,15}):[A-Za-z0-9_-]{20,128}$/;
function aad(org,bot,revision){
 if(!ORG.test(org)||!BOT.test(bot)||!Number.isSafeInteger(revision)||revision<1)throw Error('invalid_bot_binding');
 return Buffer.from(JSON.stringify(['crm-tenant-bot-token-v1',org,bot,revision]));
}
function keyFromEnv(value){
 if(typeof value!=='string'||!/^[a-fA-F0-9]{64}$/.test(value))throw Error('bot_encryption_key_required');
 const key=Buffer.from(value,'hex');if(key.every(b=>b===key[0]))throw Error('bot_encryption_key_required');return key;
}
function seal(key,org,bot,revision,token){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('bot_encryption_key_required');
 const binding=aad(org,bot,revision),match=typeof token==='string'&&TOKEN.exec(token);if(!match||match[1]!==bot)throw Error('invalid_bot_token');
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(binding);
 const ciphertext=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);return {version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
}
function decode(value,minimum,maximum){
 if(typeof value!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))throw Error('invalid');
 const buffer=Buffer.from(value,'base64');if(buffer.length<minimum||buffer.length>maximum||buffer.toString('base64')!==value)throw Error('invalid');return buffer;
}
function unseal(key,org,bot,revision,box){
 try{
  if(!Buffer.isBuffer(key)||key.length!==32||!box||box.version!==1||Object.keys(box).sort().join(',')!=='ciphertext,iv,tag,version')throw Error();
  const iv=decode(box.iv,12,12),tag=decode(box.tag,16,16),data=decode(box.ciphertext,26,144),cipher=crypto.createDecipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(aad(org,bot,revision));cipher.setAuthTag(tag);const token=Buffer.concat([cipher.update(data),cipher.final()]).toString('utf8');const match=TOKEN.exec(token);if(!match||match[1]!==bot)throw Error();return token;
 }catch(_){throw Error('bot_credentials_unavailable');}
}
module.exports={keyFromEnv,seal,unseal};
