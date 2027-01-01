'use strict';
// Experimental, non-integrated boundary: it does not change the running server.
// Callers must execute mutations under a single durable DB transaction/lock.
const crypto=require('node:crypto');
const identity=require('../workflow/identity');
const {preview}=require('./tenant-migration-preview');
const {isDeepStrictEqual}=require('node:util');
const orgId=/^(?:first|org_[a-f0-9]{32})$/;
const empty=()=>({updates:[],conversations:{},sends:{},jobs:[]});
function container(source){
 const p=preview(source);return {version:1,organizations:p.organizations};
}
function entries(root){
 if(!root||root.version!==1||!root.organizations||typeof root.organizations!=='object'||Array.isArray(root.organizations))throw Error('invalid_organizations');
 const items=Object.entries(root.organizations);
 if(!items.length||!Object.hasOwn(root.organizations,'first'))throw Error('invalid_organizations');
 for(const [id,org] of items){
  if(!orgId.test(id)||!org||typeof org!=='object'||typeof org.name!=='string'||!org.state||typeof org.state!=='object'||Array.isArray(org.state))throw Error('invalid_organizations');
  // Also check fundamental state shape, without copying or normalizing data.
  const s=org.state;
  if(!Array.isArray(s.updates)||!s.conversations||typeof s.conversations!=='object'||Array.isArray(s.conversations)||!s.sends||typeof s.sends!=='object'||Array.isArray(s.sends)||(s.jobs!==undefined&&!Array.isArray(s.jobs)))throw Error('invalid_organizations');
  if(s.staffUsers!==undefined&&(!s.staffUsers||typeof s.staffUsers!=='object'||Array.isArray(s.staffUsers)))throw Error('invalid_organizations');
  if(s.staffSessions!==undefined&&(!s.staffSessions||typeof s.staffSessions!=='object'||Array.isArray(s.staffSessions)))throw Error('invalid_organizations');
 }
 return items;
}
// A tenant's identity comes only from an active server-issued session, never a
// request-supplied organization ID. Duplicated session keys fail closed.
function resolve(root,token){
 const items=entries(root);if(typeof token!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(token))return null;
 const key=identity.hash(token),matches=items.filter(([,org])=>Object.hasOwn(org.state.staffSessions||{},key));
 if(matches.length!==1)return null;
 const [id,org]=matches[0],session=org.state.staffSessions[key],user=session&&org.state.staffUsers?.[session.userId];
 if(!user||user.id!==session.userId||user.active!==true||!Number.isFinite(session.expiresAt)||session.expiresAt<=Date.now())return null;
 return {organizationId:id,user,state:org.state};
}
// Only a prevalidated password hash is accepted. Callers must validate the
// password and apply admission/rate limits before calling this function.
function register(root,{organizationName,login,name,secret}){
 const items=entries(root);
 if(typeof organizationName!=='string'||!organizationName.trim()||organizationName.length>120)return {error:'Укажите название клиники (до 120 символов).'};
 const problem=identity.credentials(login,name,'12345678');if(problem)return {error:problem};
 if(!secret||typeof secret.salt!=='string'||!/^[a-f0-9]{32}$/i.test(secret.salt)||typeof secret.hash!=='string'||!/^[a-f0-9]{64}$/i.test(secret.hash))return {error:'Некорректные данные учётной записи.'};
 const key=login.toLowerCase();
 if(items.some(([,org])=>Object.values(org.state.staffUsers||{}).some(user=>typeof user?.login==='string'&&user.login.toLowerCase()===key)))return {error:'Такой логин уже занят.'};
 const state=empty(),made=identity.bootstrap(state,{login,name},secret);
 if(made.error)throw Error('registration_failed');
 let id;do{id='org_'+crypto.randomUUID().replaceAll('-','');}while(Object.hasOwn(root.organizations,id));
 root.organizations[id]={name:organizationName.trim(),state};
 return {organizationId:id,user:made.user,token:made.token};
}
function legacyUnchanged(root,source){const first=entries(root).find(([id])=>id==='first')[1].state;return isDeepStrictEqual(first,source);}
module.exports={container,resolve,register,legacyUnchanged};
