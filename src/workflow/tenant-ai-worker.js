'use strict';
const crypto=require('node:crypto');
const {context,shortContext,riskyOutput,aiFailureReason}=require('./triage');
const {contactQuestion}=require('./patient-autofill');
const {queueHandoffNotice}=require('./handoff-notice');
const aiSettings=require('./ai-settings');
const providerSettings=require('./tenant-ai-provider');
const {createExternalClient}=require('../integrations/http-client');
const {createAI}=require('../integrations/ai');
const {createGigachatFetch}=require('../integrations/gigachat-transport');
const {createTelegram}=require('../integrations/telegram');

const ORG=/^org_[a-f0-9]{32}$/;
const LEASE_MS=180_000,MAX_GENERATION_ATTEMPTS=5,MAX_SEND_RETRIES=3;
const BACKOFF_BASE_MS=1_000,BACKOFF_MAX_MS=5*60_000;
const id=()=>crypto.randomUUID().replaceAll('-','');
const digest=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const backoff=attempt=>Math.min(BACKOFF_MAX_MS,BACKOFF_BASE_MS*2**Math.max(0,Math.min(20,attempt-1)));
const clearLease=job=>{delete job.owner;delete job.leaseUntil;};
const jobKey=(job,attempt)=>{
 if(job.kind==='notice')return String(job.id)+(attempt>1?'_r'+attempt:'');
 const update=String(job.updateId??'');if(!update||update.length>300||/[\u0000-\u001f\u007f]/.test(update))throw Error('tenant_ai_job_identity_invalid');
 return 'auto_'+update+(attempt>1?'_r'+attempt:'');
};
function tenantSendMessageId(result,fallback){
 const value=result?.result?.message_id;if((typeof value==='number'&&Number.isSafeInteger(value)&&value>0)||(typeof value==='string'&&/^\d{1,30}$/.test(value)))return String(value);
 return String(fallback);
}
function makeHandoff(c,reason,now){
 if(!c||c.mode==='assigned')return;
 c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;c.waitingPaused=true;
 c.handoff={reason:String(reason||'Проверьте диалог вручную').slice(0,300),summary:shortContext(c).slice(0,1200),at:new Date(now).toISOString()};
}
function activeSendKey(job){return typeof job.sendKey==='string'&&job.sendKey.length>=1&&job.sendKey.length<=340?job.sendKey:'';}
function unknownSend(state,job,c,now,reason='Результат отправки неизвестен — проверьте Telegram вручную'){
 const key=activeSendKey(job),entry=key?state.sends[key]:null;
 if(entry?.status==='sent'){job.stage='sent';job.sentAt=entry.sentAt||new Date(now).toISOString();clearLease(job);return;}
 if(entry&&entry.status==='pending'){entry.status='unknown';entry.updatedAt=new Date(now).toISOString();entry.errorCode='send_outcome_unknown';}
 else if(key&&!entry){state.sends[key]={chatId:job.chatId,jobId:job.id,tenantId:job.tenantId,status:'unknown',at:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),provider:'telegram_bot_api',errorCode:'send_record_missing'};}
 job.stage='unknown';job.failureCode='send_outcome_unknown';job.failureReason=reason;job.unknownAt=new Date(now).toISOString();clearLease(job);makeHandoff(c,reason,now);
}
function requiredSettings(state,organizationId,key){
 const box=state.tenantAiProviderCipher;if(!box)return null;
 if(!key)throw Error('tenant_ai_encryption_key_unavailable');
 return providerSettings.open(key,organizationId,box);
}
function publicFailure(error,provider='gemini'){
 return {code:'ai_provider_error',reason:aiFailureReason(error,provider)};
}
function retryableAiError(error){
 if(error?.status===429||error?.status>=500&&error?.status<=599)return true;
 if(error?.name==='TimeoutError'||error?.name==='AbortError')return true;
 for(let cause=error,depth=0;cause&&depth<4;cause=cause.cause,depth++)if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(cause.code))return true;
 return false;
}
function sendFailure(result,error){
 if(error){
  if(Number.isInteger(error.status)&&error.status>=400&&error.status<500)return {status:'failed',retryable:error.status===429,errorCode:error.status===429?'telegram_rate_limited':'telegram_rejected'};
  return {status:'unknown',retryable:false,errorCode:'telegram_send_outcome_unknown'};
 }
 if(result&&result.ok===true&&result.result&&((Number.isSafeInteger(result.result.message_id)&&result.result.message_id>0)||(typeof result.result.message_id==='string'&&/^\d{1,30}$/.test(result.result.message_id))))return {status:'sent',messageId:String(result.result.message_id)};
 if(result&&result.ok===false){const code=Number(result.error_code);return {status:'failed',retryable:code===429,errorCode:code===429?'telegram_rate_limited':'telegram_rejected'};}
 return {status:'unknown',retryable:false,errorCode:'telegram_send_outcome_unknown'};
}
function owns(state,task,stage){
 const job=state.jobs.find(row=>row?.id===task.jobId&&row.owner===task.owner&&row.tenantId===task.organizationId&&row.chatId===task.chatId&&row.stage===stage);
 return job||null;
}
function settingsVersion(state){return aiSettings.current(state).version;}
function latestInboundId(c){return c?.messages?.filter(message=>message.direction==='in').at(-1)?.id??null;}
function markFailedJob(state,job,c,code,reason,now,stage='dead_letter'){
 job.stage=stage;job.failureCode=code;job.failureReason=String(reason||'Проверьте диалог вручную').slice(0,300);job.deadLetterAt=stage==='dead_letter'?new Date(now).toISOString():undefined;clearLease(job);makeHandoff(c,job.failureReason,now);
}
function queuedAge(job,now){const queuedAt=Date.parse(job.createdAt),age=Number.isFinite(queuedAt)?Math.max(0,now-queuedAt):0;job.lastQueueWaitMs=age;return age;}
function claimJob(state,organizationId,bot,key,now,maxGenerationAttempts=MAX_GENERATION_ATTEMPTS){
 state.jobs=Array.isArray(state.jobs)?state.jobs:[];state.sends=state.sends&&typeof state.sends==='object'?state.sends:{};
 for(const job of state.jobs){
  if(!job||job.tenantId!==organizationId||!['generating','sending'].includes(job.stage)||Number.isFinite(job.leaseUntil)&&job.leaseUntil>now)continue;
  const c=state.conversations?.[job.chatId];
  if(job.stage==='sending')unknownSend(state,job,c,now);
  else{
   const attempts=Number.isSafeInteger(job.generationAttempts)?job.generationAttempts:0;
   if(attempts>=maxGenerationAttempts)markFailedJob(state,job,c,'ai_worker_lease_expired','Обработка ИИ прервалась несколько раз — проверьте диалог вручную',now);
   else{job.stage='queued';job.nextAttemptAt=now+backoff(attempts);job.lastFailureCode='ai_worker_lease_expired';job.lastFailureReason='Обработка ИИ прервалась; безопасная повторная попытка запланирована';clearLease(job);}
  }
 }
 const occupied=new Set(state.jobs.filter(j=>j?.tenantId===organizationId&&['generating','sending'].includes(j.stage)).map(j=>j.chatId));
 for(const job of state.jobs){
  if(!job||job.tenantId!==organizationId||job.stage!=='queued'||Number(job.nextAttemptAt||0)>now||occupied.has(job.chatId))continue;
  const c=state.conversations?.[job.chatId];
  if(typeof job.chatId!=='string'||!/^-?\d{1,20}$/.test(job.chatId)||!c||c.id!==job.chatId||!Array.isArray(c.messages)){markFailedJob(state,job,c,'conversation_missing','Диалог не найден — проверьте задание вручную',now,'failed');continue;}
  if((c.channel||'telegram')!=='telegram'){markFailedJob(state,job,c,'tenant_channel_unsupported','Для tenant AI доступен только Telegram Bot API',now,'failed');continue;}
  if(job.retryMode==='send'){
   const previous=state.sends[job.retryFromSendKey];
   const authorized=previous&&previous.status==='failed'&&(previous.retryable===true||previous.manualConfirmedNotSent===true)&&typeof previous.text==='string'&&previous.text.length>0;
   const unchanged=job.lastInputId===latestInboundId(c);
   if(!authorized||!unchanged||c.mode==='assigned'){
    markFailedJob(state,job,c,'send_retry_not_safe','Повтор отправки небезопасен или диалог изменился — проверьте вручную',now,'failed');continue;
   }
   const attempts=(Number.isSafeInteger(job.sendAttempts)?job.sendAttempts:0)+1;
   let sendKey;try{sendKey=jobKey(job,attempts);}catch(_){markFailedJob(state,job,c,'tenant_ai_job_identity_invalid','Некорректное задание — проверьте вручную',now,'failed');continue;}
   if(Object.hasOwn(state.sends,sendKey)){
    const existing=state.sends[sendKey];if(existing?.status==='sent'){job.stage='sent';job.sentAt=existing.sentAt||new Date(now).toISOString();continue;}
    if(existing?.status==='pending'||existing?.status==='unknown'){job.sendKey=sendKey;job.stage='sending';job.leaseUntil=now;unknownSend(state,job,c,now);continue;}
    markFailedJob(state,job,c,'duplicate_send_key','Повтор отправки заблокирован: ключ уже использован',now,'failed');continue;
   }
   const queueWaitMs=queuedAge(job,now),owner=id(),timestamp=new Date(now).toISOString();job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='sending';job.sendAttempts=attempts;job.sendKey=sendKey;job.retryMode='';job.updatedAt=timestamp;
   state.sends[sendKey]={tenantId:organizationId,chatId:job.chatId,jobId:job.id,updateId:job.updateId??null,status:'pending',at:timestamp,provider:'telegram_bot_api',botId:bot.botId,botRevision:bot.revision,attempt:attempts,text:previous.text,textHash:digest(previous.text),idempotencyKey:sendKey,retryOf:job.retryFromSendKey};
   occupied.add(job.chatId);
   return {organizationId,jobId:job.id,owner,chatId:job.chatId,sendKey,text:previous.text,kind:'send_retry',botId:bot.botId,botRevision:bot.revision,attempt:attempts,asked:null,queueWaitMs};
  }
  const waiting=job.kind==='waiting_reply',notice=job.kind==='notice',expected=waiting||notice?'waiting':'ai';
  if(c.mode!==expected||c.waitingPaused){job.stage='done';job.completedAt=new Date(now).toISOString();continue;}
  if(!notice&&job.settingsVersion!==settingsVersion(state)){
   markFailedJob(state,job,c,'ai_settings_changed','Настройки поведения ИИ изменились — проверьте диалог вручную',now);continue;
  }
  let config;
  try{config=aiSettings.current(state).config;}catch(_){config=null;}
  let provider=null;
  const fixed=notice||job.kind==='intake'||(waiting&&typeof job.reply==='string'&&job.reply.length>0);
  if(!fixed){
   try{provider=requiredSettings(state,organizationId,key);}catch(_){markFailedJob(state,job,c,'tenant_ai_credentials_unavailable','Провайдер ИИ недоступен: проверьте ключ и настройки клиники',now);continue;}
   if(!provider?.apiKey){markFailedJob(state,job,c,'tenant_ai_provider_not_configured','Провайдер ИИ не настроен для этой клиники — проверьте диалог',now);continue;}
  }
  let text='',asked=null;
  if(notice){const noticeText=queueHandoffNotice(c,job);text=noticeText.text;asked=noticeText.asked;}
  else if(job.kind==='intake'||waiting&&typeof job.reply==='string'&&job.reply.length>0)text=String(job.reply||'');
  const queueWaitMs=queuedAge(job,now),owner=id(),timestamp=new Date(now).toISOString(),activeSettings=aiSettings.current(state);
  job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='generating';job.generationAttempts=(Number.isSafeInteger(job.generationAttempts)?job.generationAttempts:0)+1;job.claimMode=c.mode;job.claimModeVersion=c.modeVersion||0;job.claimSettingsVersion=activeSettings.version;job.claimProviderVersion=provider?.version||0;job.claimHistoryHash=digest(context(c));job.lastInputId=latestInboundId(c);job.updatedAt=timestamp;
  occupied.add(job.chatId);
  return {organizationId,jobId:job.id,owner,chatId:job.chatId,kind:job.kind||'reply',mode:c.mode,modeVersion:c.modeVersion||0,settingsVersion:activeSettings.version,providerVersion:provider?.version||0,provider,clinic:config,history:context(c),historyHash:job.claimHistoryHash,updateId:job.updateId,urgent:!!job.urgent,reply:text,text,asked,botId:bot.botId,botRevision:bot.revision,generationAttempt:job.generationAttempts,lastInputId:job.lastInputId,queueWaitMs};
 }
}
function createTenantAiWorker(options={}){
 let {store,botRegistry,key,fetch:fetchImpl,aiTimeoutMs=60_000,now=()=>Date.now(),onError=()=>{},onMetric=()=>{},onProviderRequest=(_provider,operation)=>operation(),maxGenerationAttempts=MAX_GENERATION_ATTEMPTS,maxSendRetries=MAX_SEND_RETRIES}=options;
 if(!store||typeof store.transactForWorker!=='function'||!botRegistry||typeof botRegistry.credentialsForWorker!=='function'||!Number.isSafeInteger(aiTimeoutMs)||aiTimeoutMs<1000||aiTimeoutMs>300_000||typeof now!=='function'||typeof onError!=='function'||typeof onMetric!=='function'||typeof onProviderRequest!=='function'||!Number.isSafeInteger(maxGenerationAttempts)||maxGenerationAttempts<1||maxGenerationAttempts>10||!Number.isSafeInteger(maxSendRetries)||maxSendRetries<0||maxSendRetries>5)throw Error('invalid_tenant_ai_worker');
 if(key!==null&&key!==undefined&&(!Buffer.isBuffer(key)||key.length!==32))throw Error('tenant_ai_encryption_key_unavailable');
 key=key?Buffer.from(key):null;fetchImpl=fetchImpl||global.fetch;if(typeof fetchImpl!=='function')throw Error('fetch_unavailable');
 const telegramExternal=createExternalClient(fetchImpl);let secureGigachatFetch=null;
 function report(error){try{onError(error==='tenant_ai_worker_error'?'tenant_ai_worker_error':'tenant_ai_worker_error');}catch(_){}}
 function metric(event,values={}){const item={event};if(Number.isSafeInteger(values.queueWaitMs)&&values.queueWaitMs>=0)item.queueWaitMs=values.queueWaitMs;try{onMetric(item);}catch(_){}}
 function aiFor(settings){
  const runtime=providerSettings.toRuntimeConfig(settings,aiTimeoutMs);let providerFetch=fetchImpl;
  if(runtime.aiProvider==='gigachat'&&!optionsFetchProvided){secureGigachatFetch||=createGigachatFetch(fetchImpl);providerFetch=secureGigachatFetch;}
  const external=createExternalClient(providerFetch);return createAI(runtime,external,providerFetch);
 }
 const optionsFetchProvided=typeof options.fetch==='function';
 async function markClaimFailure(organizationId,bot,jobId,code,reason){
  if(!bot)return false;const current=now();
  try{return await store.transactForWorker(organizationId,state=>{
   const job=state.jobs.find(row=>row?.id===jobId&&row.tenantId===organizationId&&row.stage==='queued');if(!job)return false;
   markFailedJob(state,job,state.conversations?.[job.chatId],code,reason,current);return true;
  },{botId:bot.botId,revision:bot.revision});}catch(_){return false;}
 }
 async function claim(organizationId,bot){
  return store.transactForWorker(organizationId,(state,_name,scope)=>claimJob(state,organizationId,bot,key,now(),maxGenerationAttempts),{botId:bot.botId,revision:bot.revision});
 }
 async function requeueUnsent(task){
  const current=now();return store.transactForWorker(task.organizationId,state=>{
   const job=owns(state,task,'generating');if(!job)return false;
   const c=state.conversations?.[task.chatId];job.stage='queued';job.nextAttemptAt=current;job.updatedAt=new Date(current).toISOString();clearLease(job);
   if(!c||c.mode!==task.mode||((c.modeVersion||0)!==task.modeVersion)||digest(context(c))!==task.historyHash){job.stage='done';job.completedAt=new Date(current).toISOString();}
   return true;
  });
 }
 async function recordGenerationFailure(task,failure){
  const current=now();return store.transactForWorker(task.organizationId,state=>{
   const job=owns(state,task,'generating');if(!job)return {status:'stale'};
   const c=state.conversations?.[task.chatId];
   if(!c||c.mode!==task.mode||(c.modeVersion||0)!==task.modeVersion||digest(context(c))!==task.historyHash){job.stage='done';job.completedAt=new Date(current).toISOString();clearLease(job);return {status:'stale'};}
   job.failureCode=failure.code;job.failureReason=String(failure.reason||'Ошибка ИИ — проверьте диалог').slice(0,300);job.lastFailureAt=new Date(current).toISOString();
   if(failure.retryable&&job.generationAttempts<maxGenerationAttempts){job.stage='queued';job.nextAttemptAt=current+backoff(job.generationAttempts);job.updatedAt=new Date(current).toISOString();clearLease(job);return {status:'retry',nextAttemptAt:job.nextAttemptAt};}
   markFailedJob(state,job,c,failure.code,failure.reason,current,'dead_letter');return {status:'dead_letter'};
  });
 }
 async function prepareSend(task,text,asked){
  const current=now();
  return store.transactForWorker(task.organizationId,state=>{
   const job=owns(state,task,'generating'),c=state.conversations?.[task.chatId];if(!job||!c)return null;
   if(job.leaseUntil<=current){job.stage='queued';job.nextAttemptAt=current+backoff(job.generationAttempts||1);clearLease(job);return null;}
   if(c.mode!==task.mode||(c.modeVersion||0)!==task.modeVersion||digest(context(c))!==task.historyHash||task.mode==='waiting'&&c.waitingPaused){job.stage='done';job.completedAt=new Date(current).toISOString();clearLease(job);return null;}
   if(!job.urgent&&state.jobs.some(other=>other!==job&&other.tenantId===task.organizationId&&other.chatId===job.chatId&&other.stage==='queued'&&other.kind!=='notice')){job.stage='done';job.completedAt=new Date(current).toISOString();clearLease(job);return null;}
   if(job.kind!=='notice'&&settingsVersion(state)!==task.settingsVersion){markFailedJob(state,job,c,'ai_settings_changed','Настройки поведения ИИ изменились — проверьте диалог вручную',current,'done');return null;}
   if(task.provider&&task.provider.version!==task.providerVersion){markFailedJob(state,job,c,'tenant_ai_provider_changed','Настройки провайдера ИИ изменились — проверьте диалог вручную',current,'done');return null;}
   if(task.provider){let currentProvider;try{currentProvider=requiredSettings(state,task.organizationId,key);}catch(_){markFailedJob(state,job,c,'tenant_ai_credentials_unavailable','Провайдер ИИ недоступен: проверьте настройки клиники',current,'dead_letter');return null;}
    if(!currentProvider||currentProvider.version!==task.providerVersion){markFailedJob(state,job,c,'tenant_ai_provider_changed','Настройки провайдера ИИ изменились — проверьте диалог вручную',current,'done');return null;}}
   if(typeof text!=='string'||!text.trim()||text.length>3500||riskyOutput(text)){markFailedJob(state,job,c,'ai_response_requires_review','Ответ ИИ требует проверки сотрудника',current);return null;}
   const sendAttempts=(Number.isSafeInteger(job.sendAttempts)?job.sendAttempts:0)+1;let sendKey;
   try{sendKey=jobKey(job,sendAttempts);}catch(_){markFailedJob(state,job,c,'tenant_ai_job_identity_invalid','Некорректное задание — проверьте вручную',current,'failed');return null;}
   const previous=state.sends[sendKey];
   if(previous){
    if(previous.status==='sent'){job.stage='sent';job.sentAt=previous.sentAt||new Date(current).toISOString();clearLease(job);return null;}
    if(['pending','unknown'].includes(previous.status)){job.sendKey=sendKey;unknownSend(state,job,c,current);return null;}
    markFailedJob(state,job,c,'duplicate_send_key','Повтор отправки заблокирован: ключ уже использован',current,'failed');return null;
   }
   const timestamp=new Date(current).toISOString(),entry={tenantId:task.organizationId,chatId:task.chatId,jobId:job.id,updateId:job.updateId??null,status:'pending',at:timestamp,provider:'telegram_bot_api',botId:task.botId,botRevision:task.botRevision,attempt:sendAttempts,text:text.trim(),textHash:digest(text.trim()),idempotencyKey:sendKey};
   job.stage='sending';job.sendAttempts=sendAttempts;job.sendKey=sendKey;job.leaseUntil=current+LEASE_MS;job.updatedAt=timestamp;state.sends[sendKey]=entry;
   return {organizationId:task.organizationId,jobId:job.id,owner:task.owner,chatId:task.chatId,sendKey,botId:task.botId,botRevision:task.botRevision,attempt:sendAttempts,text:text.trim(),asked:asked||null,before:task.lastInputId,kind:job.kind||'reply'};
  },{botId:task.botId,revision:task.botRevision});
 }
 async function finishSend(task,bot,outcome){
  const current=now();return store.transactForWorker(task.organizationId,state=>{
   const job=owns(state,task,'sending'),entry=state.sends?.[task.sendKey],c=state.conversations?.[task.chatId];
   if(!job||!entry||entry.status!=='pending'||entry.jobId!==task.jobId||entry.chatId!==task.chatId||entry.tenantId!==task.organizationId||entry.botId!==task.botId||entry.botRevision!==task.botRevision||entry.textHash!==digest(task.text))return {status:'unresolved'};
   const timestamp=new Date(current).toISOString();entry.updatedAt=timestamp;entry.errorCode=outcome.errorCode||'';
   if(outcome.status==='sent'){
    entry.status='sent';entry.sentAt=timestamp;job.stage='sent';job.sentAt=timestamp;clearLease(job);
    if(c){if(task.asked&&latestInboundId(c)===task.before)c.awaitingContactReply=task.asked;
     c.messages.push({id:outcome.messageId||task.sendKey,direction:'out',author:task.kind==='notice'?'system':'ai',text:task.text,at:timestamp,channel:'telegram'});}
    return {status:'sent'};
   }
   if(outcome.status==='unknown'){
    unknownSend(state,job,c,current);return {status:'unknown'};
   }
   entry.status='failed';entry.retryable=!!outcome.retryable;entry.failedAt=timestamp;job.failureCode=outcome.errorCode||'telegram_rejected';job.failureReason=outcome.retryable?'Telegram ограничил частоту отправки; безопасная повторная попытка запланирована':'Telegram отклонил отправку; проверьте диалог вручную';
   if(outcome.retryable&&job.sendAttempts<=maxSendRetries){job.stage='queued';job.retryMode='send';job.retryFromSendKey=task.sendKey;job.nextAttemptAt=current+backoff(job.sendAttempts);job.updatedAt=timestamp;clearLease(job);return {status:'retry',nextAttemptAt:job.nextAttemptAt};}
   markFailedJob(state,job,c,job.failureCode,job.failureReason,current,outcome.retryable?'dead_letter':'failed');return {status:outcome.retryable?'dead_letter':'failed'};
  },{botId:bot.botId,revision:bot.revision});
 }
 async function deliver(task,bot){
  let response,error;try{response=await onProviderRequest('telegram_bot_api',()=>createTelegram(telegramExternal,bot.token).send(task.chatId,task.text));}catch(e){error=e;}
  const result=sendFailure(response,error);
  if(result.status==='sent')result.messageId=tenantSendMessageId(response,task.sendKey);
  return finishSend(task,bot,result);
 }
 async function runOnce(organizationId){
  if(!ORG.test(organizationId))throw Error('invalid_tenant_worker_scope');
  let bot;try{bot=await botRegistry.credentialsForWorker(organizationId);}catch(_){report('tenant_ai_worker_error');return {status:'bot_unavailable'};}
  if(!bot)return {status:'no_bot'};
  if(bot.organizationId!==organizationId||!/^\d{5,15}$/.test(String(bot.botId))||!Number.isSafeInteger(bot.revision)||typeof bot.token!=='string'||!bot.token){report('tenant_ai_worker_error');return {status:'bot_unavailable'};}
  let task;try{task=await claim(organizationId,bot);}catch(e){if(e.message==='tenant_ai_bot_changed')return {status:'stale_bot'};report('tenant_ai_worker_error');return {status:'claim_failed'};}
  if(!task)return {status:'idle'};
  metric('tenant_ai_job_claimed',{queueWaitMs:task.queueWaitMs});
  if(task.kind==='send_retry')return deliver(task,bot);
  let text=task.text||'',asked=task.asked||null,decision=null;
  const fixed=task.kind==='notice'||task.kind==='intake'||task.kind==='waiting_reply'&&!!task.reply;
  if(!fixed){
   if(!task.provider?.apiKey){const failure={code:'tenant_ai_provider_not_configured',reason:'Провайдер ИИ не настроен для этой клиники — проверьте диалог',retryable:false};const result=await recordGenerationFailure(task,failure);return {status:result.status};}
   let ai;try{ai=aiFor(task.provider);}catch(_){const result=await recordGenerationFailure(task,{code:'tenant_ai_provider_unavailable',reason:'Провайдер ИИ недоступен: проверьте настройки клиники',retryable:false});return {status:result.status};}
   if(ai.configError){const result=await recordGenerationFailure(task,{code:'tenant_ai_provider_invalid',reason:'Провайдер ИИ не настроен для этой клиники — проверьте настройки',retryable:false});return {status:result.status};}
   try{decision=await onProviderRequest(task.provider.provider,()=>ai.decide(task.history,{waiting:task.mode==='waiting',clinic:task.clinic}));}
   catch(e){const result=await recordGenerationFailure(task,{...publicFailure(e,task.provider.provider),retryable:retryableAiError(e)});return {status:result.status};}
   if(!decision||decision.action!=='reply'||typeof decision.reply!=='string'||!decision.reply.trim()||decision.reply.length>3500||riskyOutput(decision.reply)){
    const result=await recordGenerationFailure(task,{code:'ai_response_requires_review',reason:'Ответ ИИ требует проверки сотрудника',retryable:false});return {status:result.status};
   }
   text=decision.reply.trim();asked=contactQuestion(text);
  }else if(task.kind==='waiting_reply'&&!text&&task.mode==='waiting')text='Ваше сообщение передано сотруднику. Точный срок ответа неизвестен.';
  const reservation=await (async()=>{try{return await prepareSend(task,text,asked);}catch(e){if(e.message==='tenant_ai_bot_changed'){await requeueUnsent(task).catch(()=>{});return null;}throw e;}})();
  if(!reservation)return {status:'stale'};
  return deliver(reservation,bot);
 }
 return {runOnce,constants:{leaseMs:LEASE_MS,maxGenerationAttempts,maxSendRetries,backoff}};
}
module.exports={createTenantAiWorker,constants:{LEASE_MS,MAX_GENERATION_ATTEMPTS,MAX_SEND_RETRIES,BACKOFF_BASE_MS,BACKOFF_MAX_MS,backoff,claimJob,sendFailure}};
