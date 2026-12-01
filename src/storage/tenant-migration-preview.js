'use strict';
// An in-memory migration rehearsal only. This module performs no writes and is
// not used by the server; no candidate produced here is an operational store.
const {isDeepStrictEqual}=require('node:util');
function preview(source){
  if(!source||typeof source!=='object'||Array.isArray(source)||!Array.isArray(source.updates)||!source.conversations||typeof source.conversations!=='object'||Array.isArray(source.conversations)||!source.sends||typeof source.sends!=='object'||Array.isArray(source.sends)||(source.jobs!==undefined&&!Array.isArray(source.jobs)))throw Error('invalid_source');
  // Copy every property, including fields unknown to this release. In particular,
  // leave historical jobs, sessions and encrypted staff credentials untouched.
  const snapshot=structuredClone(source);
  const candidate={format:'tenant-migration-preview-v1',organizations:{first:{name:'Первая клиника',state:snapshot}}};
  if(!isDeepStrictEqual(source,candidate.organizations.first.state))throw Error('preview_mismatch');
  return candidate;
}
function counts(state){
 const objectCount=x=>x&&typeof x==='object'&&!Array.isArray(x)?Object.keys(x).length:0;
 return {conversations:objectCount(state.conversations),messages:Object.values(state.conversations).reduce((n,c)=>n+(Array.isArray(c?.messages)?c.messages.length:0),0),patients:objectCount(state.manualPatients),tasks:objectCount(state.manualTasks),staff:objectCount(state.staffUsers),sessions:objectCount(state.staffSessions),jobs:Array.isArray(state.jobs)?state.jobs.length:0,audit:Array.isArray(state.audit)?state.audit.length:0};
}
module.exports={preview,counts};
