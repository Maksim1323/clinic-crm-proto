'use strict';
// LOCAL TEST ONLY. Reservation primitives, not an AI worker. They do not call
// providers, send messages, schedule work, or recover expired jobs.
const crypto=require('node:crypto');
const {context,shortContext,riskyOutput}=require('./triage');
const {queueHandoffNotice}=require('./handoff-notice');
const settings=require('./ai-settings');
const identity=require('./identity');
const LEASE_MS=180000;
const historyHash=c=>crypto.createHash('sha256').update(context(c)).digest('hex');
function openExperimentalTenantAiClaim(store){
 if(!store||typeof store.transactWithBot!=='function')throw Error('experimental_store_required');
 function current(s,task){
  const j=s.jobs.find(x=>x.id===task.jobId&&x.owner===task.owner),c=s.conversations[task.chatId];
  if(!j||j.stage!=='generating'||j.leaseUntil<=Date.now()||j.botRevision!==task.botRevision||j.botRoute!==task.botRoute||j.chatId!==task.chatId||!c||!Array.isArray(c.messages))return false;
  if(c.mode!==j.claimMode||(c.modeVersion||0)!==j.claimModeVersion||c.waitingPaused||settings.current(s).version!==j.claimSettingsVersion||historyHash(c)!==j.claimHistoryHash)return false;
  if(j.kind!=='notice'&&s.jobs.some(x=>x!==j&&x.chatId===j.chatId&&x.stage==='queued'&&x.kind!=='notice'))return false;
  return true;
 }
 async function claim(org,bot){
  return store.transactWithBot(org,bot,s=>{
   // Never steal an expired reservation automatically; recovery must be offline.
   if(s.jobs.some(j=>j.stage==='generating'||j.stage==='sending'))return null;
   let job,c,active;
   // Invalid or obsolete queued jobs must not starve all later clinic work.
   // For uncertain state, stop automation and leave a human-readable handoff.
   for(let checked=0;checked<100;checked++){
    job=s.jobs.find(j=>j.stage==='queued');if(!job)return null;
    c=s.conversations[job.chatId];active=settings.current(s);
    const notice=job.kind==='notice',expectedWaiting=notice||job.kind==='waiting_reply';
    const eligible=c&&Array.isArray(c.messages)&&['ai','waiting'].includes(c.mode)&&!c.waitingPaused&&(notice||active.version===(job.settingsVersion??0))&&(expectedWaiting===(c.mode==='waiting'));
    if(eligible)break;
    job.stage='done';
    if(c&&Array.isArray(c.messages)&&c.mode!=='assigned'&&!c.waitingPaused){c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;c.waitingPaused=true;c.handoff={reason:'Задание устарело — проверьте диалог',summary:shortContext(c),at:new Date().toISOString()};}
    job=null;
   }
   if(!job)return null;
   const owner=crypto.randomUUID(),now=Date.now();
   job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='generating';job.botRevision=bot.revision;job.botRoute=bot.route;
   job.claimMode=c.mode;job.claimModeVersion=c.modeVersion||0;job.claimSettingsVersion=active.version;job.claimHistoryHash=historyHash(c);
   if(job.kind==='notice'){const notice=queueHandoffNotice(c,job);job.claimNoticeText=notice.text;job.claimNoticeAsked=notice.asked;job.claimBefore=c.messages.filter(m=>m.direction==='in').at(-1)?.id||null;}
   return {organizationId:org,jobId:job.id,owner,chatId:job.chatId,botRevision:bot.revision,botRoute:bot.route,mode:c.mode,modeVersion:c.modeVersion||0,settingsVersion:active.version,history:context(c),clinic:structuredClone(active.config),kind:job.kind||'',reply:job.kind==='notice'?job.claimNoticeText:job.reply||''};
  });
 }
 // A positive snapshot is not permission to send: reserve() must perform the
 // validation again in the same transaction as recording pending delivery.
 async function isCurrent(task){
  if(!task||typeof task.organizationId!=='string'||typeof task.owner!=='string')return false;
  try{return await store.transactWithBot(task.organizationId,{revision:task.botRevision,route:task.botRoute},s=>current(s,task));}
  catch(e){if(e.message==='bot_changed'||e.message==='organization_not_found'||e.message==='invalid_bot')return false;throw e;}
 }
 async function reserve(task,text){
  if(!task||typeof task.organizationId!=='string'||typeof task.owner!=='string'||typeof text!=='string'||!text.trim()||text.length>3500||riskyOutput(text))return null;
  try{return await store.transactWithBot(task.organizationId,{revision:task.botRevision,route:task.botRoute},s=>{
   if(!current(s,task))return null;
   const j=s.jobs.find(x=>x.id===task.jobId&&x.owner===task.owner);
   const notice=j.kind==='notice';
   if(notice?(!/^notice_[a-f0-9]{32}$/.test(j.id)||text.trim()!==j.claimNoticeText):(!Number.isSafeInteger(j.updateId)||j.updateId<0))return null;
   const key=notice?j.id:'auto_'+String(j.updateId).padStart(20,'0');if(Object.hasOwn(s.sends,key))return null;
   // A pending send blocks reconnect. No actual network transmission happens
   // in this experiment; an uncertain result must never be retried blindly.
   j.stage='sending';j.leaseUntil=Date.now()+LEASE_MS;
   s.sends[key]={chatId:j.chatId,status:'pending',at:new Date().toISOString(),kind:'experimental_auto',jobId:j.id,owner:j.owner,botRevision:j.botRevision,botRoute:j.botRoute,textHash:crypto.createHash('sha256').update(text.trim()).digest('hex')};
   return {organizationId:task.organizationId,chatId:j.chatId,jobId:j.id,owner:j.owner,key,botRevision:j.botRevision,botRoute:j.botRoute,text:text.trim()};
  });}catch(e){if(e.message==='bot_changed'||e.message==='organization_not_found'||e.message==='invalid_bot')return null;throw e;}
 }
 // A network caller would invoke this only after recording a pending send. The
 // result must not be inferred from timeout: unknown means possible delivery.
 async function finish(reservation,result){
  if(!reservation||typeof reservation.organizationId!=='string'||typeof reservation.key!=='string'||typeof reservation.text!=='string'||!result||!['sent','failed','unknown'].includes(result.status)||(result.status==='sent'&&(!Number.isSafeInteger(result.messageId)||result.messageId<1)))throw Error('invalid_send_result');
  return store.transact(reservation.organizationId,s=>{
   const entry=s.sends[reservation.key],j=s.jobs.find(x=>x.id===reservation.jobId&&x.owner===entry?.owner),c=s.conversations[reservation.chatId];
   const digest=crypto.createHash('sha256').update(reservation.text).digest('hex');
   if(!entry||entry.kind!=='experimental_auto'||entry.status!=='pending'||entry.owner!==reservation.owner||entry.jobId!==reservation.jobId||entry.chatId!==reservation.chatId||entry.botRevision!==reservation.botRevision||entry.botRoute!==reservation.botRoute||entry.textHash!==digest||!j||j.stage!=='sending'||!c||!Array.isArray(c.messages))return false;
   entry.status=result.status;entry.finishedAt=new Date().toISOString();j.stage='done';
   if(result.status==='sent'){
    if(j.kind==='notice'&&j.claimNoticeAsked&&c.messages.filter(m=>m.direction==='in').at(-1)?.id===j.claimBefore)c.awaitingContactReply=j.claimNoticeAsked;
    c.messages.push({id:String(result.messageId),direction:'out',author:j.kind==='notice'?'system':'ai',text:reservation.text,at:entry.finishedAt});
   }
   else if(c.mode!=='assigned'){
    c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;c.waitingPaused=true;
    c.handoff={reason:result.status==='unknown'?'Результат отправки неизвестен — проверьте Telegram':'Telegram не подтвердил отправку ответа',summary:shortContext(c),at:entry.finishedAt};
   }
   return true;
  });
 }
 // Atomically hand off an unchanged AI dialogue and enqueue exactly one notice.
 // A changed bot, dialogue, or settings invalidate the entire operation.
 async function handoff(task,reason){
  if(!task||typeof task.organizationId!=='string'||typeof task.owner!=='string'||!['provider_failure','handoff'].includes(reason))throw Error('invalid_handoff');
  try{return await store.transactWithBot(task.organizationId,{revision:task.botRevision,route:task.botRoute},s=>{
   if(!current(s,task))return false;
   const job=s.jobs.find(x=>x.id===task.jobId&&x.owner===task.owner),c=s.conversations[task.chatId];
   if(c.mode!=='ai')return false;
   const initialContext=c.intake?.initialText||'',summary=(initialContext?'Начальный запрос: '+initialContext+' | ':'')+shortContext(c);
   job.stage='done';delete c.intake;delete c.waitingPaused;c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;
   c.handoff={reason:reason==='provider_failure'?'Ошибка ИИ — нужна проверка сотрудника':'Ответ ИИ требует проверки сотрудника',summary:summary.slice(0,1200),initialContext,at:new Date().toISOString()};
   const assignee=settings.current(s).config.defaultAssignee;
   if(!c.assigneeUserId&&assignee&&s.staffUsers?.[assignee]?.active){c.assigneeUserId=assignee;identity.audit(s,{id:'system',name:'Система'},'ai_auto_assigned','conversation',c.id);}
   s.jobs.push({id:'notice_'+crypto.randomUUID().replaceAll('-',''),chatId:c.id,kind:'notice',stage:'queued',urgent:false});return true;
  });}catch(e){if(e.message==='bot_changed'||e.message==='organization_not_found'||e.message==='invalid_bot')return false;throw e;}
 }
 // Cancel generation without network side effects. Only the owning worker may
 // end its own still-generating job; never overwrite a staff-taken dialogue.
 async function stop(task,reason){
  if(!task||typeof task.organizationId!=='string'||typeof task.owner!=='string'||!['provider_failure','handoff','stale'].includes(reason))throw Error('invalid_stop');
  const update=(s,botCurrent)=>{
   const j=s.jobs.find(x=>x.id===task.jobId&&x.owner===task.owner),c=s.conversations[task.chatId];
   if(!j||j.stage!=='generating'||j.chatId!==task.chatId)return false;
   const sameMode=c&&c.mode===j.claimMode&&(c.modeVersion||0)===j.claimModeVersion;
   const later=s.jobs.some(x=>x!==j&&x.chatId===j.chatId&&x.stage==='queued'&&x.kind!=='notice');
   const safeNewer=reason==='stale'&&botCurrent&&sameMode&&!c.waitingPaused&&settings.current(s).version===j.claimSettingsVersion&&later;
   // A notice invalidated before reservation may be recalculated against the
   // newer message; no external send has occurred at the generating stage.
   if(safeNewer&&j.kind==='notice'){j.stage='queued';delete j.owner;delete j.leaseUntil;return true;}
   j.stage='done';
   // Never replace a later transfer, resume, or employee takeover with the old
   // result. A queued newer message can proceed when all other guards match.
   if(c&&sameMode&&!safeNewer&&c.mode!=='assigned'){
    c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;c.waitingPaused=true;
    c.handoff={reason:reason==='provider_failure'?'Ошибка ИИ — проверьте диалог':reason==='handoff'?'Ответ требует проверки сотрудника':'Диалог или настройки изменились — проверьте диалог',summary:shortContext(c),at:new Date().toISOString()};
   }
   return true;
  };
  try{return await store.transactWithBot(task.organizationId,{revision:task.botRevision,route:task.botRoute},s=>update(s,true));}
  catch(e){if(e.message==='bot_changed')return store.transact(task.organizationId,s=>update(s,false));throw e;}
 }
 return {claim,isCurrent,reserve,finish,handoff,stop};
}
module.exports={openExperimentalTenantAiClaim};
