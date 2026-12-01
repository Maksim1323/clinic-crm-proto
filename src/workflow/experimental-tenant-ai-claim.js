'use strict';
// LOCAL TEST ONLY. This is a reservation experiment, not an AI worker. It does
// not call a provider, send messages, schedule work, or recover expired jobs.
const crypto=require('node:crypto');
const {context}=require('./triage');
const settings=require('./ai-settings');
const LEASE_MS=180000;
function openExperimentalTenantAiClaim(store){
 if(!store||typeof store.transactWithBot!=='function')throw Error('experimental_store_required');
 async function claim(org,bot){
  return store.transactWithBot(org,bot,s=>{
   // Never steal an expired reservation automatically; recovery must be offline.
   if(s.jobs.some(j=>j.stage==='generating'||j.stage==='sending'))return null;
   const job=s.jobs.find(j=>j.stage==='queued'&&j.kind!=='notice');if(!job)return null;
   const c=s.conversations[job.chatId],current=settings.current(s);
   if(!c||!Array.isArray(c.messages)||!['ai','waiting'].includes(c.mode)||c.waitingPaused||current.version!==(job.settingsVersion??0))return null;
   if((job.kind==='waiting_reply')!==(c.mode==='waiting'))return null;
   const owner=crypto.randomUUID(),now=Date.now();
   job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='generating';job.botRevision=bot.revision;job.botRoute=bot.route;
   return {organizationId:org,jobId:job.id,owner,chatId:job.chatId,botRevision:bot.revision,botRoute:bot.route,mode:c.mode,modeVersion:c.modeVersion||0,settingsVersion:current.version,history:context(c),clinic:structuredClone(current.config),kind:job.kind||'',reply:job.reply||''};
  });
 }
 // Intended for experimentation only. A positive result is not permission to
 // send: state can change immediately afterwards. Send reservation must itself
 // be atomic, under both organization and bot locks, before any network call.
 async function isCurrent(task){
  if(!task||typeof task.organizationId!=='string'||typeof task.owner!=='string')return false;
  try{return await store.transactWithBot(task.organizationId,{revision:task.botRevision,route:task.botRoute},s=>{
   const j=s.jobs.find(x=>x.id===task.jobId&&x.owner===task.owner),c=s.conversations[task.chatId];
   return !!(j&&j.stage==='generating'&&j.leaseUntil>Date.now()&&j.botRevision===task.botRevision&&j.botRoute===task.botRoute&&j.chatId===task.chatId&&c&&c.mode===task.mode&&(c.modeVersion||0)===task.modeVersion&&!c.waitingPaused&&settings.current(s).version===task.settingsVersion);
  });}catch(e){if(e.message==='bot_changed'||e.message==='organization_not_found'||e.message==='invalid_bot')return false;throw e;}
 }
 return {claim,isCurrent};
}
module.exports={openExperimentalTenantAiClaim};
