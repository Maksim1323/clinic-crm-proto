'use strict';
// Recoverable credentials are optional, separately encrypted, and never used for login.
const crypto=require('node:crypto');
const marker='cliniccrm-staff-vault-v1';
function keyFromEnv(value){return typeof value==='string'&&/^[0-9a-fA-F]{64}$/.test(value)?Buffer.from(value,'hex'):null;}
function encrypt(key,plain,aad){const nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(Buffer.from(aad));const data=Buffer.concat([cipher.update(plain,'utf8'),cipher.final()]);return {v:1,iv:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};}
function decrypt(key,box,aad){if(!box||box.v!==1)throw Error('invalid_vault');const iv=Buffer.from(box.iv,'base64'),tag=Buffer.from(box.tag,'base64');if(iv.length!==12||tag.length!==16)throw Error('invalid_vault');const cipher=crypto.createDecipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(aad));cipher.setAuthTag(tag);return Buffer.concat([cipher.update(Buffer.from(box.data,'base64')),cipher.final()]).toString('utf8');}
function usable(state,key,initialize=false){if(!key)return false;const vault=state.staffPasswordVault;if(vault?.check){try{if(decrypt(key,vault.check,marker)!==marker)return false;}catch(_){return false;}}else if(vault)return false;else if(initialize)state.staffPasswordVault={check:encrypt(key,marker,marker),entries:{}};return true;}
function aad(user){return JSON.stringify([user.id,user.passwordRevision||null,user.password.salt,user.password.hash]);}
function put(state,key,user,password){if(!usable(state,key,true))throw Error('vault_unavailable');state.staffPasswordVault.entries[user.id]=encrypt(key,password,aad(user));}
function remove(state,id){if(state.staffPasswordVault?.entries)delete state.staffPasswordVault.entries[id];}
function get(state,key,user){if(!state.staffPasswordVault?.entries?.[user.id])return null;try{return decrypt(key,state.staffPasswordVault.entries[user.id],aad(user));}catch(_){return null;}}
module.exports={keyFromEnv,usable,put,get,remove};
