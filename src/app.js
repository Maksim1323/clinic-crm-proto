'use strict';
// Multi-channel prototype; storage and workflow still require clinical, privacy and operational review.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {readConfig}=require('./config');
const {openTransactionStore}=require('./storage/transaction-store');
const {createObservability,classifyRequestRoute}=require('./observability/monitor');
const {createExternalClient}=require('./integrations/http-client');
const {createAI}=require('./integrations/ai');
const {createGigachatFetch}=require('./integrations/gigachat-transport');
const {createTelegramUser}=require('./integrations/telegram-user');
const {createVk}=require('./integrations/vk');
const {createWhatsApp}=require('./integrations/whatsapp');
const {createGmail,cleanMessageId,cleanSubject,normalizeAddress}=require('./integrations/gmail');
const {createMailru}=require('./integrations/mailru');
const conversationRef=require('./workflow/conversation-ref');
const {initial,context,shortContext,trigger,bookingQuestion,riskyOutput,aiFailureReason}=require('./workflow/triage');
const {routeIntake}=require('./workflow/intake');
const {ensureBookingChangeTask}=require('./workflow/booking-change-task');
const {shouldCreateLeadFollowUp,ensureLeadFollowUpTask}=require('./workflow/lead-follow-up-task');
const availability=require('./workflow/availability');
const {createExternalScheduleClient,ExternalScheduleError}=require('./integrations/external-schedule');
const {WAITING_FALLBACK,emergency,safetyReply}=require('./workflow/waiting');
const {queueHandoffNotice}=require('./workflow/handoff-notice');
const {extractPatientInfo,applyPatientInfo,contactQuestion}=require('./workflow/patient-autofill');
const manual=require('./workflow/manual-records');
const identity=require('./workflow/identity');
const clinicLogin=require('./workflow/clinic-login');
const vault=require('./workflow/staff-password-vault');
const aiSettings=require('./workflow/ai-settings');
const patientSearch=require('./workflow/patient-search');
const staffAssistant=require('./workflow/staff-assistant');
const telegramPatient=require('./workflow/telegram-patient');
const personalCardVisibility=require('./workflow/personal-card-visibility');
const restrictedRoles=require('./workflow/restricted-role-routes');
const managementOverview=require('./workflow/management-overview');
const managementFinance=require('./workflow/management-finance');
const integrationSettings=require('./workflow/integration-settings');
const tenantAiProvider=require('./workflow/tenant-ai-provider');
const {createTenantAiWorker}=require('./workflow/tenant-ai-worker');
const {createTenantAiScheduler}=require('./workflow/tenant-ai-scheduler');
const tenantBotCrypto=require('./storage/tenant-bot-crypto');
const {isDeepStrictEqual}=require('node:util');

function createServer(options={}) {
  const env=options.env||process.env, callFetch=options.fetch||global.fetch;
  const observability=options.observability||createObservability({env,writeLog:options.observabilityLogger});
  const config=readConfig(env,options.dataFile),{admin}=config;
  const environmentConfig={...config};
  const integrationSecretsKey=integrationSettings.keyFromEnv(env.INTEGRATION_SECRETS_KEY);
  // Never let process-wide provider credentials become tenant runtime state.
  let activeIntegrationSettings=options.tenantStore?integrationSettings.blank():integrationSettings.fromEnvironment(environmentConfig);
  let integrationSource=options.tenantStore?'unavailable':'environment',integrationsInitialized=false;
  const autoEnabled=integrationSettings.AUTO_REPLY_ENABLED;
  let ai,telegramUser,vk,whatsapp,gmail,mailru;
  const legacyBotConfigurationPresent=!!(env.TELEGRAM_BOT_TOKEN||env.TELEGRAM_WEBHOOK_SECRET);
  if(legacyBotConfigurationPresent&&!options.testOrganizations&&!options.tenantStore)throw Error('legacy_telegram_configuration_removed');
  const testHashOnlyPasswords=options.testHashOnlyPasswords===true;
  const testRestrictedRoles=options.testRestrictedRoles===true;
  const testPostgresRoles=options.testPostgresRoles===true;
  if(!['legacy','restricted'].includes(config.staffAccessMode))throw Error('invalid_staff_access_mode');
  if(!['legacy-vault','hash-only'].includes(config.staffPasswordMode))throw Error('invalid_staff_password_mode');
  const hashOnlyPasswords=testHashOnlyPasswords||config.staffPasswordMode==='hash-only';
  const restrictedRolesEnabled=testRestrictedRoles||config.staffAccessMode==='restricted';
  if(config.staffAccessMode==='restricted'&&!hashOnlyPasswords)throw Error('restricted_staff_access_requires_hash_only_passwords');
  // This test-only flag is deliberately narrower than the normal deployment
  // configuration. It may target only the named loopback disposable database.
  if(testPostgresRoles){let u;try{u=new URL(env.DATABASE_URL);}catch(_){throw Error('role_postgres_test_requires_local_sandbox');}if(!testHashOnlyPasswords||!testRestrictedRoles||env.RENDER||u.protocol!=='postgresql:'||u.hostname!=='127.0.0.1'||u.port!=='55439'||u.pathname!=='/crm_roles_sandbox'||u.username!=='user'||u.password||u.search||u.hash)throw Error('role_postgres_test_requires_local_sandbox');}
  if(testHashOnlyPasswords&&(options.tenantStore||options.testOrganizations))throw Error('hash_only_test_requires_single_store');
  const vaultKey=vault.keyFromEnv(env.STAFF_PASSWORD_VAULT_KEY);
  const vaultIssue='Хранилище паролей не настроено или ключ не подходит. Проверьте STAFF_PASSWORD_VAULT_KEY в Render.';
  // Booking changes create only an internal human follow-up task; this does
  // not connect to the scheduling system or claim the appointment was changed.
  if(testHashOnlyPasswords&&(config.requireDatabase||options.testStore||(!testPostgresRoles&&(config.databaseUrl||!options.dataFile))))throw Error('hash_only_test_requires_disposable_file');
  if(testRestrictedRoles&&(config.requireDatabase||options.testStore||options.tenantStore||options.testOrganizations||(!testPostgresRoles&&(config.databaseUrl||!options.dataFile))||typeof options.fetch!=='function'))throw Error('restricted_roles_test_requires_disposable_file_and_fake_fetch');
  if(config.staffAccessMode==='restricted'&&(options.testStore||options.tenantStore||options.testOrganizations))throw Error('restricted_staff_mode_requires_single_store');
  const validStaffRole=role=>identity.ROLES.has(role)||(restrictedRolesEnabled&&role==='operator');
  // Tenant mode is selected only by the explicit runtime bootstrap. Keep every
  // unscoped access forbidden even if the injected adapter has one.
  const tenantStore=options.tenantStore||null;
  if(tenantStore&&(options.testStore||options.testOrganizations||options.testBots||options.testSimulatedAutoReply||options.testSimulatedWebhook||legacyBotConfigurationPresent||config.telegramApiId||config.telegramApiHash||config.telegramSession))throw Error('unsafe_tenant_configuration');
  if(tenantStore&&(!tenantStore.ready||typeof tenantStore.ready.then!=='function'||typeof tenantStore.check!=='function'||typeof tenantStore.login!=='function'||typeof tenantStore.register!=='function'||typeof tenantStore.transactByToken!=='function'||typeof tenantStore.close!=='function'))throw Error('invalid_tenant_store');
  const storageMonitoring={onLockWait:(storage,durationMs)=>observability.recordDbLockWait(storage,durationMs),onPoolError:storage=>observability.log('error','db_pool_error',{storage,error_type:'internal_error'})};
  if(typeof tenantStore?.setMonitoring==='function')tenantStore.setMonitoring(storageMonitoring);
  const store=tenantStore?{ready:tenantStore.ready,kind:tenantStore.kind,transact:async()=>{throw Error('unscoped_tenant_transaction_forbidden');},close:()=>tenantStore.close()}:options.testStore||openTransactionStore(config,storageMonitoring);
  const external=createExternalClient(callFetch);
  let tenantBotRegistry=options.tenantBotRegistry||null;
  if(tenantBotRegistry&&!tenantStore)throw Error('tenant_bot_registry_requires_tenant_store');
  if(tenantStore&&env.TENANT_BOT_ENCRYPTION_KEY){
    const key=tenantBotCrypto.keyFromEnv(env.TENANT_BOT_ENCRYPTION_KEY);
    if(integrationSecretsKey&&crypto.timingSafeEqual(key,integrationSecretsKey))throw Error('tenant_encryption_keys_must_be_distinct');
    if(!tenantBotRegistry){if(typeof tenantStore.createBotRegistry!=='function')throw Error('tenant_bot_registry_unavailable');tenantBotRegistry=tenantStore.createBotRegistry({key,external,webhookBaseUrl:config.telegramWebhookBaseUrl});}
  }
  if(tenantBotRegistry&&(!tenantStore||typeof tenantBotRegistry.ready!=='function'||typeof tenantBotRegistry.connectForToken!=='function'||typeof tenantBotRegistry.rotateForToken!=='function'||typeof tenantBotRegistry.disconnectForToken!=='function'||typeof tenantBotRegistry.reconcileForToken!=='function'||typeof tenantBotRegistry.statusForToken!=='function'||typeof tenantBotRegistry.processWebhook!=='function'))throw Error('invalid_tenant_bot_registry');
  let tenantAiWorker=null,tenantAiScheduler=null;
  if(tenantStore&&tenantBotRegistry&&typeof tenantStore.transactForWorker==='function'&&typeof tenantStore.pendingOrganizations==='function'&&typeof tenantBotRegistry.credentialsForWorker==='function'){
    tenantAiWorker=createTenantAiWorker({store:tenantStore,botRegistry:tenantBotRegistry,key:integrationSecretsKey,fetch:options.fetch,aiTimeoutMs:config.aiTimeoutMs,onError:()=>observability.log('error','tenant_ai_worker_error',{worker:'tenant',error_type:'internal_error'}),onMetric:metric=>{if(metric.event==='tenant_ai_job_claimed')observability.recordQueueAge('tenant',metric.queueWaitMs);},onProviderRequest:observability.measureProviderRequest});
    tenantAiScheduler=createTenantAiScheduler({store:tenantStore,worker:{runOnce:(organizationId,correlationId)=>observability.runWithCorrelationId(correlationId,()=>tenantAiWorker.runOnce(organizationId))},onError:()=>observability.log('error','tenant_ai_scheduler_error',{worker:'tenant',error_type:'internal_error'}),onMetric:metric=>observability.runWithCorrelationId(metric.correlationId,()=>{observability.setWorkerActive('tenant',metric.active);observability.log('info',metric.event,{worker:'tenant',active:metric.active,duration_ms:metric.durationMs});})});
  }
  const externalSchedule=createExternalScheduleClient(options.externalScheduleDependencies||{});
  // Local experimental injection remains separate from the new tenant adapter.
  const testOrganizations=options.testOrganizations||null,testBots=options.testBots||null;
  const legacyClinicName=testOrganizations||tenantStore?'':clinicLogin.clinicName(env);
  if(testOrganizations&&!options.testStore||testBots&&!testOrganizations)throw Error('experimental_store_required');
  // Explicit internal test injection only; no environment or HTTP switch can
  // activate tenant auto-reply. Never accept a real global Telegram token here.
  const testSimulatedAuto=options.testSimulatedAutoReply===true;
  if(testSimulatedAuto&&(!testOrganizations||!testBots||legacyBotConfigurationPresent||config.telegramApiId||config.telegramApiHash||config.telegramSession))throw Error('invalid_test_ai_simulation');
  const simulatedWebhook=options.testSimulatedWebhook||null;
  if(simulatedWebhook&&(!testSimulatedAuto||typeof simulatedWebhook.activate!=='function'))throw Error('invalid_test_webhook_simulation');
  const testTelegramWebhookSecret=options.testTelegramWebhook&&typeof options.testTelegramWebhook.secret==='string'?options.testTelegramWebhook.secret:null;
  if(options.testTelegramWebhook&&(typeof testTelegramWebhookSecret!=='string'||!testTelegramWebhookSecret||testTelegramWebhookSecret.length>256||testOrganizations||tenantStore))throw Error('invalid_test_telegram_webhook');
  function makeProviderSet(settings){
    const runtimeConfig={...environmentConfig,...integrationSettings.toRuntimeConfig(settings)};
    const aiFetch=runtimeConfig.aiProvider==='gigachat'&&!options.fetch?createGigachatFetch(callFetch):callFetch;
    return {
      config:runtimeConfig,
      ai:createAI(runtimeConfig,aiFetch===callFetch?external:createExternalClient(aiFetch),aiFetch),
      telegramUser:createTelegramUser(runtimeConfig,options.telegramUserDependencies||{}),
      vk:createVk(runtimeConfig,callFetch),whatsapp:createWhatsApp(runtimeConfig,callFetch),
      gmail:createGmail(runtimeConfig,callFetch),mailru:createMailru(runtimeConfig,options.mailruDependencies||{})
    };
  }
  function observeAI(client,provider){
    const observed={...client};
    for(const method of ['decide','staffAssist'])if(typeof client?.[method]==='function')observed[method]=(...args)=>observability.measureProviderRequest(provider,()=>client[method](...args));
    return observed;
  }
  function installProviderSet(settings,set=makeProviderSet(settings)){
    Object.assign(config,integrationSettings.toRuntimeConfig(settings));
    activeIntegrationSettings=settings;
    ai=observeAI(set.ai,set.config?.aiProvider||config.aiProvider);telegramUser=set.telegramUser;vk=set.vk;whatsapp=set.whatsapp;gmail=set.gmail;mailru=set.mailru;
  }
  installProviderSet(activeIntegrationSettings);
  let integrationsChanging=false,pollingDone=Promise.resolve();
  function channelCredentialsConfigured(channel){
    if(tenantStore)return false;
    if(testOrganizations)return channel==='telegram'&&testSimulatedAuto;
    return channel==='telegram'?!!telegramUser?.configured:channel==='vk'?!!vk?.configured:channel==='whatsapp'?!!whatsapp?.configured:channel==='gmail'?!!gmail?.configured:channel==='mailru'?!!mailru?.configured:false;
  }
  function channelConfigured(channel){
    if(tenantStore||!integrationsInitialized)return false;
    if(testOrganizations)return channel==='telegram'&&testSimulatedAuto;
    return !!activeIntegrationSettings.channels?.[channel]?.enabled&&channelCredentialsConfigured(channel);
  }
  function channelAvailable(channel,testReady=false){return testOrganizations?channel==='telegram'&&testReady:channelConfigured(channel);}
  function channelConfiguredFor(channel,tenantContext){
    if(!tenantStore)return channelConfigured(channel);
    return channel==='telegram'&&tenantContext?.botStatus==='active'&&['active','retiring'].includes(tenantContext?.routeStatus)&&/^org_[a-f0-9]{32}$/.test(tenantContext?.organizationId||'');
  }
  function tenantProviderConfigured(state,tenantContext){
    if(!tenantStore)return true;
    if(!integrationSecretsKey||!tenantContext?.organizationId||!state?.tenantAiProviderCipher)return false;
    try{return !!tenantAiProvider.open(integrationSecretsKey,tenantContext.organizationId,state.tenantAiProviderCipher).apiKey;}catch(_){return false;}
  }
  const LEASE_MS=180000,LEASE_HEARTBEAT_MS=45000,MAX_AI_GENERATION_ATTEMPTS=3,AI_RETRY_BASE_MS=1000,AI_RETRY_MAX_MS=60_000;
  const aiRetryDelay=attempt=>Math.min(AI_RETRY_MAX_MS,AI_RETRY_BASE_MS*2**Math.max(0,Math.min(10,attempt-1)));
  const clearJobLease=job=>{delete job.owner;delete job.leaseUntil;};
  function retryableAiError(error){
    if(error?.status===429||Number.isInteger(error?.status)&&error.status>=500&&error.status<=599)return true;
    if(error?.name==='TimeoutError'||error?.name==='AbortError')return true;
    for(let cause=error,depth=0;cause&&depth<4;cause=cause.cause,depth++)if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(cause.code))return true;
    return false;
  }
  function channelName(channel){return ({telegram:'Telegram',vk:'VK',whatsapp:'WhatsApp',gmail:'Gmail',mailru:'Mail.ru'})[channel]||'канал';}
  async function sendChannel(channel,conversation,text){
    if(!channelConfigured(channel))throw Error('channel_not_configured');
    const address=conversation.channelAddress||conversation.providerConversationId||conversation.id;
    if(channel==='telegram')return telegramUser.send(address,text);
    if(channel==='vk')return vk.send(address,text);
    if(channel==='whatsapp')return whatsapp.send(address,text);
    if(channel==='gmail')return gmail.send({to:address,threadId:conversation.providerConversationId,replyToMessageId:conversation.replyToMessageId,references:conversation.emailReferences,subject:conversation.emailSubject,text});
    if(channel==='mailru')return mailru.send({to:address,subject:conversation.emailSubject,inReplyTo:conversation.replyToMessageId,references:conversation.emailReferences,text});
    throw Error('channel_not_configured');
  }
  function providerMessageId(result,fallback){return String(result?.result?.message_id||result?.messageId||result?.message_id||fallback);}
  function updateEmailReply(state,c,result){
    if(!['gmail','mailru'].includes(c.channel))return;
    const messageId=cleanMessageId(result?.replyMessageId||(c.channel==='mailru'?result?.messageId:''));if(!messageId)return;
    const references=[...(Array.isArray(c.emailReferences)?c.emailReferences:[]),c.replyToMessageId,messageId].map(cleanMessageId).filter(Boolean);
    c.emailReferences=[...new Set(references)].slice(-20);c.replyToMessageId=messageId;
    if(c.channel==='mailru'){state.emailMessageThreads||={};state.emailMessageThreads[messageId]=c.id;const keys=Object.keys(state.emailMessageThreads);for(const key of keys.slice(0,Math.max(0,keys.length-5000)))delete state.emailMessageThreads[key];}
  }
  function equal(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y);}
  function json(res,status,data){const body=JSON.stringify(data);res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(body);}
  function fail(res,status,message){json(res,status,{error:message});}
  function tenantBotFailure(res,e){
    if(e.message==='unauthorized'){fail(res,401,'Сессия закончилась. Войдите снова.');return true;}
    if(e.message==='forbidden'){fail(res,403,'Только управляющий может управлять Telegram-ботом.');return true;}
    if(['invalid_bot','invalid_bot_token'].includes(e.message)){fail(res,400,'Проверьте токен бота.');return true;}
    if(['bot_verification_failed','webhook_inspection_failed'].includes(e.message)){fail(res,502,'Telegram не подтвердил настройки бота.');return true;}
    if(e.message==='webhook_result_unknown'){json(res,502,{error:'Результат операции с Telegram неизвестен. Проверьте статус и выполните сверку.',code:'webhook_result_unknown',unknownOutcome:true});return true;}
    if(['bot_already_connected','bot_not_connected','bot_identity_mismatch','bot_send_pending','webhook_already_configured','webhook_ownership_mismatch','webhook_result_unresolved','webhook_operation_in_progress'].includes(e.message)){fail(res,409,'Операция конфликтует с текущей настройкой бота. Проверьте статус или выполните сверку.');return true;}
    if(['webhook_base_url_required','invalid_webhook_base_url','bot_encryption_key_required','bot_encryption_key_mismatch','unsupported_bot_schema','invalid_bot_configuration','tenant_bot_registry_unavailable','tenant_roundtrip_mismatch'].includes(e.message)){fail(res,503,'Tenant Telegram Bot API не настроен или временно недоступен.');return true;}
    return false;
  }
  function plain(res,status,value){res.writeHead(status,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(String(value));}
  const authFailures=new Map();
  function limitBootstrap(req){const key=req.socket.remoteAddress||'unknown',now=Date.now(),r=(authFailures.get(key)||[]).filter(t=>now-t<60000);if(r.length>=10)return false;r.push(now);authFailures.set(key,r);return true;}
  const deny=(status,message)=>Object.assign(new Error(message),{httpStatus:status});
  async function rawBody(req,maxBytes=64*1024){let size=0,chunks=[];for await(const part of req){size+=part.length;if(size>maxBytes)throw Error('too_large');chunks.push(part);}return Buffer.concat(chunks);}
  async function body(req,maxBytes=64*1024){const raw=await rawBody(req,maxBytes);if(!raw.length)return {};try{return JSON.parse(raw.toString('utf8'));}catch(_){throw Error('bad_json');}}
  const response=(status,data)=>({status,data});
  const error=(status,message)=>response(status,{error:message});
  const publicSession=user=>restrictedRolesEnabled?{...(['manager','operator'].includes(user.role)?restrictedRoles.staffAccount(user):user),restrictedMode:true}:user;
  const staffAccount=user=>restrictedRolesEnabled?restrictedRoles.staffAccount(user):user;
  function autoAssign(state,c,preferred){
    if(c.assigneeUserId)return;const target=[preferred,aiSettings.current(state).config.defaultAssignee].find(id=>id&&state.staffUsers?.[id]?.active&&(!restrictedRolesEnabled||state.staffUsers[id].role!=='manager'));
    if(target){c.assigneeUserId=target;identity.audit(state,{id:'system',name:'Система'},'ai_auto_assigned','conversation',c.id);}
  }
  function queuedJob(fields){const createdAt=new Date().toISOString();return {...fields,createdAt,updatedAt:createdAt};}
  function transfer(state,c,reason,summary,suppressNotice=false,preferred='',tenantContext=null){
    initial(c);if(c.mode==='assigned')return;
    const wasAi=c.mode==='ai',initialContext=c.intake?.initialText||'';
    const info=initialContext?'Начальный запрос: '+initialContext+' | '+shortContext(c):shortContext(c);
    delete c.intake;c.mode='waiting';c.modeVersion=(c.modeVersion||0)+1;delete c.waitingPaused;
    c.handoff={reason:String(reason||'Нужна проверка сотрудника').slice(0,300),summary:String(summary||info).slice(0,1200),initialContext,at:new Date().toISOString()};autoAssign(state,c,preferred);
    const urgentNotice=emergency(c.messages.at(-1)?.text);
    if(wasAi&&channelConfiguredFor(c.channel||'telegram',tenantContext)&&autoEnabled&&(tenantStore||!ai.configError||urgentNotice)&&!suppressNotice){const job=queuedJob({id:'notice_'+crypto.randomUUID().replaceAll('-',''),chatId:c.id,kind:'notice',stage:'queued',urgent:urgentNotice});if(tenantStore)job.tenantId=tenantContext.organizationId;state.jobs.push(job);}
  }
  function waitingIssue(c,issue){if(c.mode==='waiting'&&c.handoff&&!c.handoff.reason.includes(issue))c.handoff.reason=(issue+' · '+c.handoff.reason).slice(0,300);}
  function pauseWaiting(c,issue){if(c.mode==='waiting'){c.waitingPaused=true;waitingIssue(c,issue);}}
  function owned(state,task){const job=state.jobs.find(j=>j.id===task.jobId);return job&&job.owner===task.owner&&['generating','sending'].includes(job.stage)?job:null;}
  async function claimJob(){return store.transact(state=>{
    const now=Date.now(),timestamp=new Date(now).toISOString();
    for(const job of state.jobs.filter(row=>['generating','sending'].includes(row.stage)&&(!Number.isFinite(row.leaseUntil)||row.leaseUntil<=now))){
      const c=state.conversations[job.chatId];
      if(job.stage==='sending'){
        const sendKey=job.sendKey||(job.kind==='notice'?job.id:'auto_'+String(job.updateId??'')),entry=state.sends?.[sendKey];
        if(entry?.status==='pending'){entry.status='unknown';entry.updatedAt=timestamp;entry.errorCode='send_outcome_unknown';}
        job.sendKey=sendKey;job.stage='unknown';job.failureCode='send_outcome_unknown';job.failureReason='Результат отправки неизвестен — проверьте канал вручную';job.unknownAt=timestamp;job.updatedAt=timestamp;clearJobLease(job);
        if(c){if(c.mode!=='waiting')transfer(state,c,job.failureReason,undefined,true);pauseWaiting(c,job.failureReason);}
      }else if(!c){job.stage='done';job.completedAt=timestamp;clearJobLease(job);}
      else{
        const attempts=Number.isSafeInteger(job.generationAttempts)?job.generationAttempts:0;
        if(attempts>=MAX_AI_GENERATION_ATTEMPTS){
          job.stage='dead_letter';job.failureCode='ai_worker_lease_expired';job.failureReason='Обработка ИИ прервалась несколько раз — проверьте диалог вручную';job.deadLetterAt=timestamp;job.updatedAt=timestamp;clearJobLease(job);
          if(c.mode==='waiting')pauseWaiting(c,job.failureReason);else transfer(state,c,job.failureReason,undefined,true);
        }else{
          job.stage='queued';job.nextAttemptAt=now+aiRetryDelay(Math.max(1,attempts));job.lastFailureCode='ai_worker_lease_expired';job.lastFailureReason='Обработка ИИ прервалась; безопасная повторная попытка запланирована';job.updatedAt=timestamp;clearJobLease(job);
        }
      }
    }
    const activeChats=new Set(state.jobs.filter(job=>['generating','sending'].includes(job.stage)).map(job=>job.chatId));
    const job=state.jobs.find(row=>row.stage==='queued'&&Number(row.nextAttemptAt||0)<=now&&!activeChats.has(row.chatId));if(!job)return null;
    const c=state.conversations[job.chatId],waiting=job.kind==='waiting_reply',expected=waiting?'waiting':'ai';
    if(!c){job.stage='done';job.completedAt=timestamp;clearJobLease(job);return {skip:true};}
    const activeSettings=aiSettings.current(state);
    if(job.kind!=='notice'&&(job.settingsVersion??0)!==activeSettings.version){
      if(c.mode==='waiting')pauseWaiting(c,'Настройки ИИ изменились: проверьте диалог');else transfer(state,c,'Настройки ИИ изменились: проверьте диалог');job.stage='done';job.completedAt=timestamp;clearJobLease(job);return {skip:true};
    }
    const originalCreatedAt=Date.parse(job.createdAt);if(!Number.isFinite(originalCreatedAt))job.createdAt=timestamp;
    const queueWaitMs=Number.isFinite(originalCreatedAt)?Math.max(0,now-originalCreatedAt):0;
    job.lastQueueWaitMs=queueWaitMs;job.lastClaimedAt=timestamp;job.updatedAt=timestamp;
    if(job.kind==='notice'){
      const fixedUrgentNotice=job.urgent&&emergency(c.messages.filter(m=>m.direction==='in').at(-1)?.text);
      if(initial(c).mode!=='waiting'||!channelConfigured(c.channel||'telegram')||!autoEnabled||(ai.configError&&!fixedUrgentNotice)||c.waitingPaused){job.stage='done';job.completedAt=timestamp;return {skip:true};}
      const notice=queueHandoffNotice(c,job),owner=crypto.randomUUID();job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='sending';job.sendKey=job.id;job.lastSendStartedAt=timestamp;
      state.sends[job.id]={chatId:c.id,status:'pending',at:timestamp};
      return {jobId:job.id,owner,chatId:c.id,channel:c.channel||'telegram',channelAddress:c.channelAddress||c.id,providerConversationId:c.providerConversationId,emailSubject:c.emailSubject,replyToMessageId:c.replyToMessageId,emailReferences:c.emailReferences,notice:true,text:notice.text,asked:notice.asked,before:c.messages.filter(m=>m.direction==='in').at(-1)?.id,queueWaitMs};
    }
    if(initial(c).mode!==expected||(waiting&&c.waitingPaused)){job.stage='done';job.completedAt=timestamp;clearJobLease(job);return {skip:true};}
    const fixedUrgentReply=waiting&&job.urgent&&typeof job.reply==='string'&&!!job.reply;
    if(!channelConfigured(c.channel||'telegram')||(!fixedUrgentReply&&ai.configError)){
      if(!waiting)transfer(state,c,ai.configError||'Канал не настроен или не готов для автоответа');
      else if(ai.configError)waitingIssue(c,'ИИ не настроен: автоматический ответ недоступен');
      job.stage='done';job.completedAt=timestamp;clearJobLease(job);return {skip:true};
    }
    const owner=crypto.randomUUID(),generationAttempts=(Number.isSafeInteger(job.generationAttempts)?job.generationAttempts:0)+1;
    job.owner=owner;job.leaseUntil=now+LEASE_MS;job.stage='generating';job.generationAttempts=generationAttempts;job.lastGenerationStartedAt=timestamp;
    return {jobId:job.id,owner,chatId:c.id,channel:c.channel||'telegram',channelAddress:c.channelAddress||c.id,providerConversationId:c.providerConversationId,emailSubject:c.emailSubject,replyToMessageId:c.replyToMessageId,emailReferences:c.emailReferences,waiting,expected,version:c.modeVersion||0,settingsVersion:activeSettings.version,clinic:activeSettings.config,kind:job.kind,reply:job.reply,urgent:!!job.urgent,history:context(c),updateId:job.updateId,queueWaitMs,generationAttempt:generationAttempts};
  });}
  async function generate(task){
    if(ai.configError&&!task.urgent)return {unconfigured:true};
    try {
      return {decision:task.kind==='intake'||(task.waiting&&task.reply)?{action:'reply',reply:task.reply,reason:'',summary:''}:await ai.decide(task.history,{waiting:task.waiting,clinic:task.clinic})};
    }catch(e){return {failure:aiFailureReason(e,config.aiProvider),retryable:retryableAiError(e)};}
  }
  async function prepareSend(task,outcome){return store.transact(state=>{
    const job=owned(state,task),c=state.conversations[task.chatId],current=Date.now(),timestamp=new Date(current).toISOString();
    if(!job||job.stage!=='generating'||!c)return null;
    const generationStarted=Date.parse(job.lastGenerationStartedAt);if(Number.isFinite(generationStarted))job.lastGenerationLatencyMs=Math.max(0,current-generationStarted);
    if(job.leaseUntil<=current){job.stage='queued';job.nextAttemptAt=current+aiRetryDelay(job.generationAttempts||1);job.lastFailureCode='ai_worker_lease_expired';job.lastFailureReason='Обработка ИИ прервалась; безопасная повторная попытка запланирована';job.updatedAt=timestamp;clearJobLease(job);return null;}
    if(c.mode!==task.expected||(c.modeVersion||0)!==task.version||(task.waiting&&c.waitingPaused)){job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    if(aiSettings.current(state).version!==task.settingsVersion){if(task.waiting)pauseWaiting(c,'Настройки ИИ изменились: проверьте диалог');else transfer(state,c,'Настройки ИИ изменились: проверьте диалог');job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    let decision=outcome.decision;
    if(outcome.unconfigured){if(task.waiting)waitingIssue(c,'ИИ не настроен: автоматический ответ недоступен');else transfer(state,c,'ИИ не настроен или канал не готов для автоответа');job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    if(outcome.failure){
      if(outcome.retryable&&job.generationAttempts<MAX_AI_GENERATION_ATTEMPTS){job.stage='queued';job.nextAttemptAt=current+aiRetryDelay(job.generationAttempts);job.lastFailureCode='ai_provider_error';job.lastFailureReason=String(outcome.failure).slice(0,300);job.updatedAt=timestamp;clearJobLease(job);return null;}
      if(task.waiting){waitingIssue(c,outcome.failure);decision={action:'reply',reply:WAITING_FALLBACK,reason:'',summary:''};}
      else{transfer(state,c,outcome.failure);job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    }
    if(!task.urgent&&state.jobs.some(next=>next.chatId===c.id&&next.stage==='queued'&&next.kind!=='notice')){job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    if(decision.action==='handoff'||!decision.reply.trim()||decision.reply.length>3500||riskyOutput(decision.reply)){
      if(task.waiting)decision={action:'reply',reply:WAITING_FALLBACK,reason:'',summary:''};
      else{transfer(state,c,decision.reason||'Ответ ИИ требует проверки',decision.summary?'Сводка ИИ (требует проверки): '+decision.summary:undefined);job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    }
    const key='auto_'+String(task.updateId);
    if(state.sends[key]){if(task.waiting)pauseWaiting(c,'Результат прежней отправки не подтверждён');else transfer(state,c,'Результат прежней отправки не подтверждён',undefined,true);job.stage='done';job.completedAt=timestamp;clearJobLease(job);return null;}
    job.stage='sending';job.sendKey=key;job.leaseUntil=current+LEASE_MS;job.lastSendStartedAt=timestamp;job.updatedAt=timestamp;
    state.sends[key]={chatId:c.id,status:'pending',at:timestamp,provider:task.channel||'telegram'};
    return {...task,key,text:decision.reply.trim(),asked:contactQuestion(decision.reply),before:c.messages.filter(m=>m.direction==='in').at(-1)?.id};
  });}
  async function deliver(task){
    const channel=task.channel||'telegram';let result;try{result=await observability.measureProviderRequest(channel,()=>sendChannel(channel,{id:task.chatId,channel,channelAddress:task.channelAddress,providerConversationId:task.providerConversationId,emailSubject:task.emailSubject,replyToMessageId:task.replyToMessageId,emailReferences:task.emailReferences},task.text));}catch(_){result=null;}
    await store.transact(state=>{
      const job=owned(state,task),c=state.conversations[task.chatId];if(!job||job.stage!=='sending'||!c)return;
      const key=task.notice?task.jobId:task.key,entry=state.sends[key],current=Date.now(),timestamp=new Date(current).toISOString();
      const sendStarted=Date.parse(job.lastSendStartedAt||entry?.at);if(Number.isFinite(sendStarted))job.lastSendLatencyMs=Math.max(0,current-sendStarted);
      job.updatedAt=timestamp;
      if(!result||!result.ok){
        const uncertain=!result,issue=uncertain?'Результат отправки неизвестен — проверьте '+channelName(task.channel||'telegram')+' вручную':channelName(task.channel||'telegram')+' не подтвердил отправку ответа';
        if(entry){entry.status=uncertain?'unknown':'failed';entry.updatedAt=timestamp;entry.errorCode=uncertain?'send_outcome_unknown':'channel_rejected';}
        job.stage=uncertain?'unknown':'done';job.failureCode=uncertain?'send_outcome_unknown':'channel_rejected';job.failureReason=issue;
        if(uncertain)job.unknownAt=timestamp;else job.completedAt=timestamp;clearJobLease(job);
        if(c.mode!=='waiting')transfer(state,c,issue,undefined,true);pauseWaiting(c,issue);return;
      }
      if(entry){entry.status='sent';entry.sentAt=timestamp;entry.updatedAt=timestamp;}
      updateEmailReply(state,c,result);
      if(task.asked&&c.messages.filter(m=>m.direction==='in').at(-1)?.id===task.before)c.awaitingContactReply=task.asked;
      c.messages.push({id:providerMessageId(result,key),direction:'out',author:task.notice?'system':'ai',text:task.text,at:timestamp,channel:task.channel||'telegram'});job.stage='done';job.completedAt=timestamp;clearJobLease(job);
    });
  }
  function processInboundMessage(state,message,tenantContext=null){
    state.updates||=[];
    const eventId=message?.eventId,channel=message?.channel,eventKey=channel==='telegram'&&Number.isSafeInteger(eventId)?eventId:String(eventId??'');
    if(eventId===undefined||!['telegram','vk','whatsapp','gmail','mailru'].includes(channel)||!String(eventKey)||String(eventKey).length>300||/[\u0000-\u001f\u007f]/.test(String(eventKey)))return error(400,'Некорректное входящее сообщение');
    if(tenantStore&&(!tenantContext||!/^org_[a-f0-9]{32}$/.test(tenantContext.organizationId||'')))return error(503,'Контекст клиники для AI job недоступен.');
    const tenantId=tenantStore?tenantContext.organizationId:'';
    const canUseChannel=channelConfiguredFor(channel,tenantContext),tenantAIReady=tenantProviderConfigured(state,tenantContext);
    if(state.updates.includes(eventKey))return response(200,{ok:true});
    const emailReferences=[...new Set((Array.isArray(message.emailReferences)?message.emailReferences:[]).map(cleanMessageId).filter(Boolean))].slice(-20),replyToMessageId=cleanMessageId(message.replyToMessageId),mailruAddress=channel==='mailru'?normalizeAddress(message.address):'';
    let id=message.conversationId;
    if(channel==='mailru'){
      state.emailMessageThreads||={};
      for(const reference of [...emailReferences,replyToMessageId].filter(Boolean)){
        const known=state.emailMessageThreads[reference],conversation=conversationRef.validConversationId(known)?state.conversations[known]:null;
        if(conversation?.channel==='mailru'&&mailruAddress&&normalizeAddress(conversation.channelAddress)===mailruAddress){id=known;break;}
      }
    }
    if(!conversationRef.validConversationId(id))return error(400,'Некорректный идентификатор диалога');
    let c=state.conversations[id];const isNewConversation=!c;
    if(c&&c.channel&&c.channel!==channel)return error(409,'Канал диалога не совпадает');
    if(!c)c=state.conversations[id]={id,name:message.name||channelName(channel),channel,messages:[]};
    c.channel=channel;
    const rawAddress=message.address||c.channelAddress||'';c.channelAddress=['gmail','mailru'].includes(channel)?normalizeAddress(rawAddress):String(rawAddress).slice(0,300);
    c.providerConversationId=String(message.providerConversationId||c.providerConversationId||'').slice(0,300);
    if(message.subject!==undefined)c.emailSubject=cleanSubject(message.subject||'');
    if(replyToMessageId)c.replyToMessageId=replyToMessageId;
    if(emailReferences.length)c.emailReferences=emailReferences;
    c.name=String(message.name||c.name||channelName(channel)).replace(/[\r\n\u0000-\u001f\u007f]/g,' ').slice(0,120);
    const hasText=typeof message.text==='string'&&message.aiEligible!==false,text=typeof message.text==='string'?message.text.slice(0,4096):'[Сообщение не удалось прочитать]';
    const providerId=String(message.providerMessageId||eventKey).slice(0,300);
    initial(c);const incoming={id:providerId,direction:'in',text,at:message.at||new Date().toISOString(),channel};
    if(message.senderName)incoming.senderName=String(message.senderName).replace(/[\r\n\u0000-\u001f\u007f]/g,' ').slice(0,100);
    c.messages.push(incoming);
    if(channel==='mailru'){const messageThreadKey=cleanMessageId(message.providerMessageId);if(messageThreadKey){state.emailMessageThreads||={};state.emailMessageThreads[messageThreadKey]=id;const keys=Object.keys(state.emailMessageThreads);for(const key of keys.slice(0,Math.max(0,keys.length-5000)))delete state.emailMessageThreads[key];}}
    if(autoEnabled&&canUseChannel&&c.mode!=='assigned'&&!c.waitingPaused&&hasText&&channel==='telegram'){
      const pending=c.awaitingContactReply,extracted=extractPatientInfo(text,pending&&typeof pending==='object'?pending:false);applyPatientInfo(c,extracted,incoming);
      if(pending&&typeof pending==='object'){if(extracted.name)pending.name=false;if(extracted.phone)pending.phone=false;pending.left=(pending.left||1)-1;if(pending.left<=0||(!pending.name&&!pending.phone))delete c.awaitingContactReply;}else delete c.awaitingContactReply;
    }
    const settings=aiSettings.current(state),custom=hasText?aiSettings.match(settings.config,text):null;
    const newLeadFollowUp=shouldCreateLeadFollowUp(isNewConversation,hasText?text:'');
    if(newLeadFollowUp)ensureLeadFollowUpTask(state,c,{assigneeUserId:c.assigneeUserId||custom?.assigneeUserId||settings.config.defaultAssignee,now:Date.now(),restrictManagerTasks:restrictedRolesEnabled});
    const reason=hasText?(emergency(text)?'Срочное сообщение — возможна угроза жизни':trigger(text)||(bookingQuestion(text)?'Изменение существующей записи — нужен сотрудник':custom?'Дополнительное условие клиники':null)):'Вложение не обрабатывается — проверьте канал';
    if(c.mode==='waiting'&&c.handoff)c.handoff.summary=((c.handoff.initialContext?'Начальный запрос: '+c.handoff.initialContext+' | ':'')+shortContext(c)).slice(0,1200);
    if(c.mode==='waiting'&&reason){waitingIssue(c,reason);if(custom)autoAssign(state,c,custom.assigneeUserId);}
    if(c.mode==='waiting'&&autoEnabled&&canUseChannel&&!c.waitingPaused){
      state.jobs.filter(j=>j.chatId===c.id&&j.stage==='queued'&&j.kind==='waiting_reply'&&!j.urgent).forEach(j=>j.stage='done');
      const job=queuedJob({id:'job_'+crypto.randomUUID().replaceAll('-',''),updateId:eventKey,chatId:id,kind:'waiting_reply',reply:!hasText?(tenantStore?'Вложение передано сотруднику. Содержимое не обработано; откройте Telegram для просмотра.':'Вложение передано сотруднику. Содержимое не обработано; откройте сообщение во внешнем канале.'):emergency(text)?safetyReply(text,reason):tenantStore&&!tenantAIReady?(safetyReply(text,reason)||WAITING_FALLBACK):'',urgent:emergency(text),settingsVersion:settings.version,stage:'queued'});if(tenantStore)job.tenantId=tenantId;state.jobs.push(job);
    }
    if(c.mode==='ai'){
      if(newLeadFollowUp)transfer(state,c,reason||'Новое обращение о записи или стоимости — требуется проверка сотрудника',undefined,true,custom?.assigneeUserId,tenantContext);
      else if(reason)transfer(state,c,reason,undefined,false,custom?.assigneeUserId,tenantContext);else if(!canUseChannel)transfer(state,c,'Канал не включён или не готов для автоответа: нужен сотрудник',undefined,false,'',tenantContext);else if(tenantStore&&!tenantAIReady)transfer(state,c,'Провайдер ИИ не настроен для этой клиники — нужен сотрудник',undefined,false,'',tenantContext);else{
        const intake=routeIntake(c,text,settings.config.wording);
        if(intake){state.jobs.filter(j=>j.chatId===c.id&&j.stage==='queued'&&j.kind!=='notice').forEach(j=>j.stage='done');if(intake.handoff)transfer(state,c,intake.handoff,undefined,false,'',tenantContext);else{const job=queuedJob({id:'job_'+crypto.randomUUID().replaceAll('-',''),updateId:eventKey,chatId:id,kind:'intake',reply:intake.reply,settingsVersion:settings.version,stage:'queued'});if(tenantStore)job.tenantId=tenantId;state.jobs.push(job);}}
        else{const job=queuedJob({id:'job_'+crypto.randomUUID().replaceAll('-',''),updateId:eventKey,chatId:id,settingsVersion:settings.version,stage:'queued'});if(tenantStore)job.tenantId=tenantId;state.jobs.push(job);}
      }
    }
    if(hasText&&bookingQuestion(text))ensureBookingChangeTask(state,c);
    state.updates.push(eventKey);state.updates=state.updates.slice(-3000);return response(200,{ok:true});
  }
  function processTelegramUpdate(state,u,tenantContext=null){
    if(!Number.isSafeInteger(u.update_id))return error(400,'Некорректный update_id');
    const m=u.message;
    if(!m||!m.chat||m.chat.type!=='private'||(!['number','string'].includes(typeof m.chat.id))) {
      state.updates||=[];if(!state.updates.includes(u.update_id)){state.updates.push(u.update_id);state.updates=state.updates.slice(-3000);}return response(200,{ok:true});
    }
    const id=String(m.chat.id);if(!/^-?\d{1,20}$/.test(id))return error(400,'Некорректный чат');
    const name=[m.from?.first_name,m.from?.last_name].filter(x=>typeof x==='string').join(' ').slice(0,100)||('Telegram · '+id);
    const text=typeof m.text==='string'?m.text.slice(0,4096):'[Вложение: откройте Telegram для просмотра]';
    return processInboundMessage(state,{channel:'telegram',eventId:u.update_id,conversationId:id,address:id,providerConversationId:id,providerMessageId:String(m.message_id||u.update_id),name,senderName:name,text,at:new Date().toISOString()},tenantContext);
  }
  async function recordChannelHealth(channel,{failed=false,issue=''}={}){
    if(closed||tenantStore||testOrganizations)return;
    await store.transact(state=>{state.channelHealth||={};state.channelHealth[channel]={state:failed?'attention':'ready',checkedAt:new Date().toISOString(),issue:failed?(issue||'provider_unavailable'):''};});
  }
  let telegramStarting=false,telegramStartPromise=Promise.resolve();
  function startTelegramAccount(){
    if(!channelConfigured('telegram')||tenantStore||testOrganizations||closed||integrationsChanging)return Promise.resolve({ok:false});
    if(telegramStarting)return telegramStartPromise;
    telegramStarting=true;
    telegramStartPromise=(async()=>{
      try{
        await observability.measureProviderRequest('telegram',()=>telegramUser.start({
          loadState:()=>store.transact(state=>{state.channelState||={};const rows=state.channelState.telegramEntities;return {updateState:state.channelState.telegramUpdateState||null,entities:Array.isArray(rows)?rows:Object.values(rows||{})};}),
          saveUpdateState:updateState=>store.transact(state=>{state.channelState||={};if(updateState)state.channelState.telegramUpdateState=updateState;else delete state.channelState.telegramUpdateState;}),
          saveEntities:rows=>store.transact(state=>{state.channelState||={};const saved=Array.isArray(state.channelState.telegramEntities)?state.channelState.telegramEntities:[];const entities=new Map(saved.map(row=>[String(row?.[0]||''),row]));for(const row of rows){const id=String(row?.[0]||'');if(!/^-?\d{1,24}$/.test(id))continue;entities.delete(id);entities.set(id,row);}while(entities.size>5000)entities.delete(entities.keys().next().value);state.channelState.telegramEntities=[...entities.values()];}),
          onMessage:async message=>{const result=await store.transact(state=>processInboundMessage(state,message));if(result.status!==200)throw Error('telegram_inbound_rejected');schedule();},
          onStatus:status=>recordChannelHealth('telegram',{failed:status.state!=='ready',issue:status.issue||''})
        }));
      }catch(_){await recordChannelHealth('telegram',{failed:true,issue:'provider_unavailable'});observability.log('error','channel_start_failed',{provider:'telegram',error_type:'internal_error'});}
      finally{telegramStarting=false;}
      return {ok:telegramUser.isReady()};
    })();
    return telegramStartPromise;
  }
  async function pollGmail(){
    const profile=await gmail.profile(),cursor=await store.transact(state=>{state.channelState||={};return {historyId:state.channelState.gmailHistoryId||'',pageToken:state.channelState.gmailPageToken||''};});
    if(!cursor.historyId){await store.transact(state=>{state.channelState||={};if(!state.channelState.gmailHistoryId)state.channelState.gmailHistoryId=profile.historyId;state.channelHealth||={};state.channelHealth.gmail={state:'ready',checkedAt:new Date().toISOString(),issue:''};});return;}
    let page;
    try{page=await gmail.listHistory(cursor.historyId,100,cursor.pageToken);}
    catch(e){
      if(e.message!=='gmail_history_expired')throw e;
      const profile=await gmail.profile();await store.transact(state=>{state.channelState||={};state.channelState.gmailHistoryId=profile.historyId;delete state.channelState.gmailPageToken;state.channelHealth||={};state.channelHealth.gmail={state:'attention',checkedAt:new Date().toISOString(),issue:'history_reset'};});return;
    }
    const inbound=[];
    for(const item of page.messages){const message=await gmail.readMessage(item.id);if(message)inbound.push(message);}
    await store.transact(state=>{
      for(const message of inbound){const result=processInboundMessage(state,message);if(result.status!==200)throw Error('gmail_inbound_rejected');}
      state.channelState||={};state.channelHealth||={};
      if(page.nextPageToken)state.channelState.gmailPageToken=page.nextPageToken;
      else{state.channelState.gmailHistoryId=page.historyId;delete state.channelState.gmailPageToken;}
      const priorHealth=state.channelHealth.gmail;state.channelHealth.gmail=priorHealth?.issue==='history_reset'?{...priorHealth,checkedAt:new Date().toISOString()}:{state:'ready',checkedAt:new Date().toISOString(),issue:''};
    });
    if(inbound.length)schedule();
  }
  async function pollMailru(){
    const cursor=await store.transact(state=>{state.channelState||={};return state.channelState.mailruCursor||null;});
    const result=await mailru.poll(cursor),messages=result.messages.map(item=>{
      const root=item.references?.[0]||item.inReplyTo||item.messageId;
      return {channel:'mailru',eventId:item.eventId,conversationId:'mailru_'+crypto.createHash('sha256').update(String(root||item.eventId)).digest('hex').slice(0,32),address:item.address,providerConversationId:String(root||item.eventId).slice(0,300),providerMessageId:item.messageId,replyToMessageId:item.messageId,emailReferences:[...(item.references||[]),item.inReplyTo].filter(Boolean),subject:item.subject,name:(item.senderName||item.address)+' · Mail.ru',senderName:item.senderName,text:item.text,aiEligible:item.aiEligible,at:item.at};
    });
    await store.transact(state=>{
      for(const message of messages){const processed=processInboundMessage(state,message);if(processed.status!==200)throw Error('mailru_inbound_rejected');}
      state.channelState||={};state.channelState.mailruCursor=result.cursor;state.channelHealth||={};const priorHealth=state.channelHealth.mailru;state.channelHealth.mailru=result.reset&&cursor?{state:'attention',checkedAt:new Date().toISOString(),issue:'mailbox_reset'}:priorHealth?.issue==='mailbox_reset'?{...priorHealth,checkedAt:new Date().toISOString()}:{state:'ready',checkedAt:new Date().toISOString(),issue:''};
    });
    if(messages.length)schedule();
  }
  let pollingChannels=false;
  async function pollChannels(){
    if(closed||pollingChannels||tenantStore||testOrganizations||integrationsChanging||!integrationsInitialized)return;
    const pending=[];if(channelConfigured('gmail'))pending.push(['gmail',pollGmail]);if(channelConfigured('mailru'))pending.push(['mailru',pollMailru]);if(!pending.length)return;
    pollingChannels=true;let finish;pollingDone=new Promise(resolve=>{finish=resolve;});
    try{await Promise.all(pending.map(async([channel,poll])=>{try{await observability.measureProviderRequest(channel,poll);}catch(_){try{await recordChannelHealth(channel,{failed:true,issue:'provider_unavailable'});}catch(__){}observability.log('error','channel_poll_failed',{provider:channel,error_type:'internal_error'});}}));}
    finally{pollingChannels=false;finish();}
  }
  let integrationApplyQueue=Promise.resolve();
  function applyRuntimeIntegrationSettings(settings,source,{activate=true}={}){
    const apply=async()=>{
      if(Number.isSafeInteger(activeIntegrationSettings?.version)&&Number.isSafeInteger(settings?.version)&&settings.version<activeIntegrationSettings.version)return false;
      integrationsChanging=true;
      try{
        await pollingDone.catch(()=>{});await telegramStartPromise.catch(()=>{});
        const next=makeProviderSet(settings),previousTelegram=telegramUser,previousMailru=mailru;
        try{await previousTelegram?.close();}catch(_){}
        try{await previousMailru?.close();}catch(_){}
        installProviderSet(settings,next);integrationSource=source;integrationsInitialized=true;
      }finally{integrationsChanging=false;}
      if(activate&&!closed){
        if(channelConfigured('telegram'))startTelegramAccount();
        setImmediate(()=>pollChannels().catch(()=>{}));
      }
      return true;
    };
    const task=integrationApplyQueue.then(apply,apply);integrationApplyQueue=task.catch(()=>{});return task;
  }
  let closed=false;
  async function extendJobLease(task){
    return store.transact(state=>{
      const job=state.jobs.find(row=>row.id===task.jobId&&row.owner===task.owner&&row.chatId===task.chatId&&['generating','sending'].includes(row.stage)),current=Date.now();
      if(!job||!Number.isFinite(job.leaseUntil)||job.leaseUntil<=current)return false;
      if(job.stage==='sending'){
        const sendKey=job.sendKey||(job.kind==='notice'?job.id:'auto_'+String(job.updateId??'')),entry=state.sends?.[sendKey];
        if(!entry||entry.status!=='pending')return false;
      }
      job.leaseUntil=current+LEASE_MS;job.lastHeartbeatAt=new Date(current).toISOString();return true;
    });
  }
  async function processQueueTask(task){
    let heartbeatPending=null;
    const heartbeat=setInterval(()=>{
      if(heartbeatPending)return;
      heartbeatPending=extendJobLease(task).catch(()=>{observability.log('error','ai_worker_heartbeat_failed',{worker:tenantStore?'tenant':'legacy',error_type:'internal_error'});return false;}).finally(()=>{heartbeatPending=null;});
    },LEASE_HEARTBEAT_MS);heartbeat.unref();
    try{
      if(task.notice){await deliver(task);return;}
      const outcome=await generate(task),send=await prepareSend(task,outcome);if(send)await deliver(send);
    }finally{clearInterval(heartbeat);if(heartbeatPending)await heartbeatPending.catch(()=>{});}
  }
  const {createAiWorkerPool}=require('./workflow/ai-worker-pool');
  const aiWorkerPool=tenantStore?null:createAiWorkerPool({claim:claimJob,execute:(task,correlationId)=>observability.runWithCorrelationId(correlationId,()=>processQueueTask(task)),concurrency:config.aiWorkerPoolEnabled?config.aiWorkerConcurrency:1,onError:()=>observability.log('error','ai_worker_pool_error',{worker:'legacy',error_type:'internal_error'}),onMetric:metric=>observability.runWithCorrelationId(metric.correlationId,()=>{observability.setWorkerActive('legacy',metric.active);if(metric.event==='ai_worker_started')observability.recordQueueAge('legacy',metric.queueWaitMs);observability.log('info',metric.event,{worker:'legacy',active:metric.active,duration_ms:metric.durationMs,queue_age_ms:metric.queueWaitMs});})});
  function schedule(){if(!closed&&!testOrganizations&&!tenantStore)setImmediate(()=>aiWorkerPool.tick().catch(()=>observability.log('error','ai_queue_tick_failed',{worker:'legacy',error_type:'internal_error'})));}
  const integrationInitPromise=store.ready.then(async()=>{
    if(tenantStore||testOrganizations){integrationsInitialized=true;integrationSource='unavailable';return;}
    const stored=await store.transact(state=>({cipher:state.integrationSettingsCipher||null,restoreDrill:state.integrationsDisabledForRestoreDrill===true}));
    if(stored.cipher&&!integrationSecretsKey)throw Error('integration_secrets_key_required');
    const settings=stored.restoreDrill?integrationSettings.blank():stored.cipher?integrationSettings.decrypt(stored.cipher,integrationSecretsKey):integrationSettings.fromEnvironment(environmentConfig);
    await applyRuntimeIntegrationSettings(settings,stored.restoreDrill?'restore-drill':stored.cipher?'crm':'environment',{activate:false});
  });
  const workerTimers=tenantStore?[]:[setInterval(schedule,2000),setInterval(pollChannels,config.channelPollIntervalMs),setInterval(()=>{if(channelConfigured('telegram')&&telegramUser?.needsStart())startTelegramAccount();},config.channelPollIntervalMs)];workerTimers.forEach(timer=>timer.unref());
  const telegramBootPromise=integrationInitPromise.then(async()=>{schedule();const poll=pollChannels().catch(()=>{}),telegramStart=startTelegramAccount();await Promise.all([poll,telegramStart]);return telegramStart;}).catch(()=>({ok:false}));
  function files(req,res,pathname){const allowed={'/':['index.html','text/html; charset=utf-8'],'/index.html':['index.html','text/html; charset=utf-8'],'/css/app.css':['css/app.css','text/css; charset=utf-8'],'/images/ai-message.png':['images/ai-message.png','image/png'],'/js/app.js':['js/app.js','text/javascript; charset=utf-8'],'/js/ui-state.js':['js/ui-state.js','text/javascript; charset=utf-8'],'/js/telegram.js':['js/telegram.js','text/javascript; charset=utf-8'],'/js/restricted-role-ui.js':['js/restricted-role-ui.js','text/javascript; charset=utf-8'],'/js/staff-xlsx.js':['js/staff-xlsx.js','text/javascript; charset=utf-8'],'/js/ai-settings-ui.js':['js/ai-settings-ui.js','text/javascript; charset=utf-8'],'/js/integration-settings-ui.js':['js/integration-settings-ui.js','text/javascript; charset=utf-8'],'/js/staff-assistant-ui.js':['js/staff-assistant-ui.js','text/javascript; charset=utf-8'],'/js/external-schedule-ui.js':['js/external-schedule-ui.js','text/javascript; charset=utf-8'],'/js/ui-events.js':['js/ui-events.js','text/javascript; charset=utf-8']};if(!allowed[pathname])return false;const [name,type]=allowed[pathname];fs.readFile(path.join(__dirname,'..',name),(err,content)=>{if(err){fail(res,404,'Файл не найден');return;}res.writeHead(200,{'content-type':type,'cache-control':'no-cache','x-content-type-options':'nosniff'});res.end(content);});return true;}
  const server=http.createServer((req,res)=>observability.runWithCorrelationId(req.headers['x-request-id'],async()=>{
    const startedAt=process.hrtime.bigint();let pathname='/';try{pathname=new URL(req.url,'http://localhost').pathname;}catch(_){}
    const route=classifyRequestRoute(pathname),correlationId=observability.currentCorrelationId();let responseRecorded=false;
    res.setHeader('X-Request-ID',correlationId);res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const recordResponse=status=>{if(responseRecorded)return;responseRecorded=true;observability.recordApiRequest({method:req.method,route,status,durationMs:Number(process.hrtime.bigint()-startedAt)/1e6});};
    if(typeof res.once==='function'){res.once('finish',()=>recordResponse(res.statusCode));res.once('close',()=>{if(!res.writableFinished)recordResponse(499);});}
    else{let responseStatus=200;const originalWriteHead=res.writeHead?.bind(res),originalEnd=res.end?.bind(res);if(originalWriteHead)res.writeHead=(status,...args)=>{responseStatus=status;return originalWriteHead(status,...args);};if(originalEnd)res.end=(...args)=>{recordResponse(responseStatus);return originalEnd(...args);};}
    const checkStorage=async()=>{if(tenantStore)await tenantStore.check();else if(testOrganizations)await testOrganizations.check();else await store.transact(()=>null);};
    const runtimeStatus={status:'ok',mode:tenantStore?'tenant':testOrganizations?'experimental-multiclinic':'single-clinic',storage:store.kind};
    try{
      if(req.method==='GET'&&pathname==='/live')return json(res,200,{status:'ok'});
      if(req.method==='GET'&&pathname==='/metrics'){
        if(!observability.metricsEnabled)return fail(res,404,'Не найдено');
        const authorization=req.headers.authorization,match=typeof authorization==='string'?authorization.match(/^Bearer ([^\s]+)$/):null;
        if(!match||!observability.verifyMetricsToken(match[1])){res.setHeader('WWW-Authenticate','Bearer');return fail(res,401,'Недопустимые учетные данные.');}
        res.writeHead(200,{'content-type':'text/plain; version=0.0.4; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});return res.end(observability.exportPrometheus());
      }
      if(req.method==='GET'&&(pathname==='/health'||pathname==='/ready')){
        try{if(pathname==='/ready')await server.ready;else await store.ready;if(testOrganizations)await testOrganizations.ready;await checkStorage();return json(res,200,runtimeStatus);}
        catch(error){observability.log('warn','readiness_check_failed',{storage:tenantStore?'tenant':'legacy',error_type:observability.classifyError(error)});return json(res,503,{status:'not_ready'});}
      }
      await store.ready;if(testOrganizations)await testOrganizations.ready;
      if(req.method==='GET'&&files(req,res,pathname))return;
      const tenantWebhookPath=pathname.match(/^\/api\/telegram\/webhook\/([A-Za-z0-9_-]{43})$/);
      if(tenantStore&&tenantWebhookPath){
        if(req.method!=='POST')return fail(res,405,'Метод не поддерживается');
        if(!tenantBotRegistry)return fail(res,503,'Подключение tenant Telegram Bot API не настроено.');
        const update=await body(req,1024*1024);if(!update||typeof update!=='object'||Array.isArray(update))return fail(res,400,'Некорректное обновление Telegram.');
        try{const result=await tenantBotRegistry.processWebhook(tenantWebhookPath[1],req.headers['x-telegram-bot-api-secret-token'],update,(state,value,tenantContext)=>processTelegramUpdate(state,value,tenantContext));if(result.status===200)tenantAiScheduler?.tick().catch(()=>{});return json(res,result.status,result.data);}
        catch(e){if(e.message==='invalid_webhook')return fail(res,403,'Недопустимый webhook.');if(e.message==='invalid_update')return fail(res,400,'Некорректное обновление Telegram.');if(['unsupported_bot_schema','bot_encryption_key_mismatch','bot_credentials_unavailable','tenant_roundtrip_mismatch'].includes(e.message))return fail(res,503,'Webhook временно недоступен.');throw e;}
      }
      if(tenantStore&&(pathname==='/api/setup-webhook'||pathname==='/api/telegram/webhook'||pathname.startsWith('/api/telegram/webhook/')||['/api/vk/callback','/api/whatsapp/webhook'].includes(pathname)))return fail(res,503,'Webhook пока недоступен в многоклиническом режиме.');
      if(testOrganizations&&['/api/vk/callback','/api/whatsapp/webhook'].includes(pathname))return fail(res,503,'Функция выключена в изолированном эксперименте.');
      if(testOrganizations&&(pathname==='/api/setup-webhook'||pathname==='/api/telegram/webhook'||!testBots&&pathname.startsWith('/api/telegram/')))return fail(res,503,'Функция выключена в изолированном эксперименте.');
      const testHook=testBots&&pathname.match(/^\/api\/telegram\/webhook\/([a-zA-Z0-9_-]{32})$/);
      if(testHook&&req.method==='POST'){
        const secret=req.headers['x-telegram-bot-api-secret-token'],found=await testBots.route(testHook[1],secret);if(!found)return fail(res,403,'Недопустимый webhook');
        const u=await body(req);if(!Number.isSafeInteger(u.update_id))return fail(res,400,'Некорректный update_id');
        let result;try{result=await testOrganizations.transactWebhook(found,testHook[1],secret,state=>processTelegramUpdate(state,u));}catch(e){if(e.message==='invalid_webhook')return fail(res,403,'Недопустимый webhook');throw e;}
        return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&pathname==='/api/telegram/webhook'){
        if(!testTelegramWebhookSecret)return fail(res,410,'Telegram Bot API webhook отключён. Подключите пользовательский аккаунт через MTProto.');
        if(testTelegramWebhookSecret!=='*'&&!equal(req.headers['x-telegram-bot-api-secret-token'],testTelegramWebhookSecret))return fail(res,403,'Недопустимый тестовый webhook');
        const u=await body(req);if(!Number.isSafeInteger(u.update_id))return fail(res,400,'Некорректный тестовый update_id');
        const result=await store.transact(state=>processTelegramUpdate(state,u));schedule();return json(res,result.status,result.data);
      }
      if(pathname==='/api/setup-webhook')return fail(res,410,'Установка Bot API webhook больше не поддерживается.');
      if(pathname==='/api/vk/callback'){
        if(!channelConfigured('vk'))return fail(res,503,'VK callback не настроен или выключен.');if(req.method!=='POST')return fail(res,405,'Метод не поддерживается');
        const payload=await body(req,256*1024);if(!vk.verifyCallback(payload))return fail(res,403,'Недопустимый callback');
        if(payload.type==='confirmation')return plain(res,200,vk.confirmationCode());
        if(payload.type==='message_new'){
          const message=vk.parseMessage(payload);if(!message)return json(res,200,{response:'ok'});
          const result=await store.transact(state=>processInboundMessage(state,message));if(result.status!==200)return fail(res,503,'Не удалось принять событие VK.');schedule();
        }
        return json(res,200,{response:'ok'});
      }
      if(pathname==='/api/whatsapp/webhook'){
        if(!channelConfigured('whatsapp'))return fail(res,503,'WhatsApp webhook не настроен или выключен.');
        if(req.method==='GET'){
          const query=new URL(req.url,'http://localhost').searchParams,challenge=whatsapp.verifyChallenge(query);
          return challenge===null?fail(res,403,'Недопустимая проверка WhatsApp.'):plain(res,200,challenge);
        }
        if(req.method!=='POST')return fail(res,405,'Метод не поддерживается');
        const raw=await rawBody(req,1024*1024);if(!whatsapp.verifySignature(raw,req.headers['x-hub-signature-256']))return fail(res,403,'Недопустимый webhook');
        let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch(_){return fail(res,400,'Некорректный JSON');}
        const messages=whatsapp.parsePayload(payload),result=await store.transact(state=>{for(const message of messages){const processed=processInboundMessage(state,message);if(processed.status!==200)return processed;}return response(200,{ok:true});});
        if(result.status!==200)return fail(res,503,'Не удалось принять событие WhatsApp.');if(messages.length)schedule();return json(res,200,{ok:true});
      }
      if(!pathname.startsWith('/api/'))return fail(res,404,'Страница не найдена');
      if(req.method==='GET'&&pathname==='/api/auth/status'){const configured=testOrganizations||tenantStore?true:await store.transact(s=>{identity.ensure(s);return Object.keys(s.staffUsers).length>0;});return json(res,200,{configured,...(tenantStore||testOrganizations&&testBots?{registrationAvailable:true}:{}),...(tenantStore?{clinicNameRequired:true}:{}),...(!testOrganizations&&!tenantStore?{legacyClinicName}:{}),...(simulatedWebhook?{testBotSettingsAvailable:true}:{})});}
      if(req.method==='POST'&&pathname==='/api/auth/register'&&(tenantStore||testOrganizations)){
        if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток. Подождите минуту.');
        const result=await (tenantStore||testOrganizations).register(await body(req));
        if(result.status===200)return json(res,200,{user:result.user,token:result.token});
        return fail(res,result.status,result.status===429?'Слишком много попыток. Подождите минуту.':result.error||'Не удалось создать клинику.');
      }
      if(req.method==='POST'&&pathname==='/api/auth/bootstrap'){
        if(testOrganizations||tenantStore)return fail(res,403,'Первоначальная настройка недоступна в этом режиме.');
        if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');const d=await body(req),problem=identity.credentials(d.login,d.name,d.password);if(problem)return fail(res,400,problem);
        if(admin.length<24||!equal(d.setupToken,admin))return fail(res,403,'Неверный ключ первоначальной настройки.');
        const secret=await identity.passwordHash(d.password),r=await store.transact(s=>identity.bootstrap(s,d,secret));return r.error?fail(res,r.status,r.error):json(res,200,{user:publicSession(r.user),token:r.token});
      }
      if(req.method==='POST'&&pathname==='/api/auth/login'){
        const d=await body(req);if(typeof d.login!=='string'||!/^[a-zA-Z0-9_.-]{3,40}$/.test(d.login)||typeof d.password!=='string'||Buffer.byteLength(d.password)>512)return fail(res,400,'Проверьте логин и пароль.');
        if(testOrganizations){const result=await testOrganizations.login(d.login,d.password);if(result.status===200)return json(res,200,{user:result.user,token:result.token});return fail(res,result.status,result.status===429?'Слишком много попыток. Подождите минуту.':'Неверный логин или пароль.');}
        if(tenantStore){
          if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
          if(typeof d.clinicName!=='string'||!d.clinicName.trim()||d.clinicName.length>120)return fail(res,400,'Укажите название клиники.');
          const result=await tenantStore.login(d.login,d.password,d.clinicName);if(result.status===200)return json(res,200,{user:result.user,token:result.token});return fail(res,result.status,result.status===429?'Слишком много попыток. Подождите минуту.':'Неверная клиника, логин или пароль.');
        }
        const snapshot=await store.transact(s=>{identity.ensure(s);return {count:identity.currentFailures(s,d.login).length,user:Object.values(s.staffUsers).find(u=>u.login.toLowerCase()===d.login.toLowerCase())||null};});
        if(snapshot.count>=10)return fail(res,429,'Слишком много попыток. Подождите минуту.');
        const verified=await identity.passwordMatches(d.password,snapshot.user?.password||{salt:'00000000000000000000000000000000',hash:'0'.repeat(64)});
        const r=await store.transact(s=>{identity.ensure(s);const u=snapshot.user&&s.staffUsers[snapshot.user.id];if(!verified||!clinicLogin.matchesLegacy(d.clinicName,legacyClinicName)||!u?.active||u.password.hash!==snapshot.user.password.hash){const first=identity.currentFailures(s,d.login).length===0;identity.failure(s,d.login);if(first)identity.audit(s,{id:'anonymous',name:'Неизвестный'},'login_failed','auth','');return null;}delete s.staffLoginFailures[identity.hash(d.login.toLowerCase())];identity.audit(s,u,'login_success','auth','');return {user:identity.publicUser(u),token:identity.issue(s,u)};});
        return r?json(res,200,{...r,user:publicSession(r.user)}):fail(res,401,'Неверная клиника, логин или пароль.');
      }
      const token=(req.headers.authorization||'').replace(/^Bearer /,'');let actor;
      const scoped=tenantStore||testOrganizations;
      const authorized=(s,u,fn,scope=null)=>{if(restrictedRolesEnabled&&(!restrictedRoles.allowed(u.role,req.method,pathname)||(pathname==='/api/manage/staff-credentials'&&!hashOnlyPasswords)))throw deny(403,'Недостаточно прав.');actor=u;return fn(s,u,scope);};
      const tx=fn=>scoped
        ?scoped.transactByToken(token,(s,u,scope)=>authorized(s,u,fn,scope)).catch(e=>{if(e.message==='unauthorized')throw deny(401,'Сессия закончилась. Войдите снова.');throw e;})
        :store.transact(s=>{const u=identity.resolve(s,token);if(!u)throw deny(401,'Сессия закончилась. Войдите снова.');return authorized(s,u,fn,null);});
      await tx(()=>null);
      const tenantBotPath=pathname.match(/^\/api\/manage\/telegram\/bot(?:\/(rotate|reconcile))?$/);
      if(tenantStore&&tenantBotPath){
        if(!tenantBotRegistry)return fail(res,503,'Tenant Telegram Bot API не настроен.');
        const subroute=tenantBotPath[1]||'';
        if(req.method==='GET'&&!subroute){try{return json(res,200,await tenantBotRegistry.statusForToken(token));}catch(e){if(tenantBotFailure(res,e))return;throw e;}}
        if(req.method==='POST'&&subroute==='reconcile'){
          const d=await body(req,1024);if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length)return fail(res,400,'Сверка не принимает данные.');
          if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
          try{return json(res,200,await tenantBotRegistry.reconcileForToken(token));}catch(e){if(tenantBotFailure(res,e))return;throw e;}
        }
        if(req.method==='POST'&&(!subroute||subroute==='rotate')){
          const d=await body(req,4096),allowed=['botToken','replaceExistingWebhook'];
          if(!d||typeof d!=='object'||Array.isArray(d)||typeof d.botToken!=='string'||Object.keys(d).some(k=>!allowed.includes(k))||('replaceExistingWebhook'in d&&typeof d.replaceExistingWebhook!=='boolean'))return fail(res,400,'Передайте токен бота и, при необходимости, явное подтверждение замены webhook.');
          if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
          try{
            const result=subroute==='rotate'?await tenantBotRegistry.rotateForToken(token,d.botToken,{replaceExistingWebhook:d.replaceExistingWebhook===true}):await tenantBotRegistry.connectForToken(token,d.botToken,{replaceExistingWebhook:d.replaceExistingWebhook===true});
            return json(res,200,result);
          }catch(e){if(tenantBotFailure(res,e))return;throw e;}
        }
        if(req.method==='DELETE'&&!subroute){
          const d=await body(req,1024);if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).some(k=>k!=='confirmExternalWebhook')||('confirmExternalWebhook'in d&&typeof d.confirmExternalWebhook!=='boolean'))return fail(res,400,'Проверьте подтверждение отключения webhook.');
          if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
          try{return json(res,200,await tenantBotRegistry.disconnectForToken(token,{confirmExternalWebhook:d.confirmExternalWebhook===true}));}catch(e){if(tenantBotFailure(res,e))return;throw e;}
        }
        return fail(res,405,'Метод не поддерживается');
      }
      if(tenantStore&&pathname==='/api/manage/integrations'){
        if(req.method==='GET'){
          const result=await tx((state,user,scope)=>{
            if(user.role!=='manager')return error(403,'Только управляющий может настраивать интеграции.');
            if(!scope?.organizationId)return error(503,'Не удалось определить клинику для настроек ИИ.');
            let current=null;try{if(state.tenantAiProviderCipher){if(!integrationSecretsKey)throw Error('tenant_ai_encryption_key_unavailable');current=tenantAiProvider.open(integrationSecretsKey,scope.organizationId,state.tenantAiProviderCipher);}}
            catch(_){return error(503,'Настройки ИИ не удалось расшифровать. Проверьте INTEGRATION_SECRETS_KEY.');}
            const view=integrationSettings.blank();view.version=current?.version||0;view.updatedAt=current?.updatedAt||'';view.updatedBy=current?.updatedBy||'';
            if(current){view.ai.provider=current.provider;if(current.provider==='gemini'){view.ai.geminiApiKey=current.apiKey;view.ai.geminiModel=current.model;}else if(current.provider==='gigachat'){view.ai.gigachatAuthKey=current.apiKey;view.ai.gigachatModel=current.model;view.ai.gigachatScope=current.scope;}else{view.ai.openaiApiKey=current.apiKey;view.ai.openaiModel=current.model;view.ai.openaiBaseUrl=current.baseUrl;}}
            return response(200,{current:integrationSettings.publicSettings(view,{encryptionReady:!!integrationSecretsKey,source:'tenant'})});
          });return json(res,result.status,result.data);
        }
        if(req.method==='PUT'){
          if(!integrationSecretsKey)return fail(res,503,'Для защищённых настроек ИИ задайте INTEGRATION_SECRETS_KEY из 64 шестнадцатеричных символов и перезапустите сервис.');
          const d=await body(req);if(!Number.isSafeInteger(d.expectedVersion)||!d.settings||typeof d.settings!=='object'||Array.isArray(d.settings))return fail(res,400,'Проверьте настройки и версию.');
          const result=await tx((state,user,scope)=>{
            if(user.role!=='manager')return error(403,'Только управляющий может настраивать интеграции.');
            if(!scope?.organizationId)return error(503,'Не удалось определить клинику для настроек ИИ.');
            const inputSettings=d.settings,ai=inputSettings.ai,channels=inputSettings.channels;
            if(!ai||typeof ai!=='object'||Array.isArray(ai)||!channels||typeof channels!=='object'||Array.isArray(channels)||inputSettings.clearSecrets!==undefined&&(!Array.isArray(inputSettings.clearSecrets)||inputSettings.clearSecrets.length)||ai.autoReplyEnabled===false)return error(400,'В многоклиническом режиме доступны только настройки провайдера ИИ.');
            for(const channel of integrationSettings.CHANNELS){const submitted=channels[channel];if(!submitted||typeof submitted!=='object'||Array.isArray(submitted)||submitted.enabled!==false||Object.entries(submitted).some(([field,value])=>field!=='enabled'&&field!=='hasSecrets'&&value!==''&&value!==undefined))return error(400,'Каналы настраиваются отдельно; в этом разделе разрешён только провайдер ИИ.');}
            let current=null;try{if(state.tenantAiProviderCipher)current=tenantAiProvider.open(integrationSecretsKey,scope.organizationId,state.tenantAiProviderCipher);}
            catch(_){return error(503,'Настройки ИИ не удалось расшифровать. Проверьте INTEGRATION_SECRETS_KEY.');}
            if((current?.version||0)!==d.expectedVersion)return error(409,'Настройки изменились. Откройте раздел заново.');
            const fields={gemini:['geminiApiKey','geminiModel'],gigachat:['gigachatAuthKey','gigachatModel'],openai:['openaiApiKey','openaiModel']},selected=fields[ai.provider];
            if(!selected)return error(400,'Выберите поддерживаемого провайдера ИИ.');
            const providerInput={provider:ai.provider,apiKey:ai[selected[0]],model:ai[selected[1]]};
            if(ai.provider==='gigachat')providerInput.scope=ai.gigachatScope;
            if(ai.provider==='openai')providerInput.baseUrl=ai.openaiBaseUrl;
            let next;try{next=tenantAiProvider.merge(current,providerInput,user.name);}
            catch(e){return error(400,e.message==='tenant_ai_api_key_required'?'Введите API key для выбранного провайдера.':'Проверьте ключ, модель и настройки провайдера ИИ.');}
            state.tenantAiProviderCipher=tenantAiProvider.seal(integrationSecretsKey,scope.organizationId,next);
            identity.audit(state,user,'tenant_ai_provider_settings_updated','integrations',next.provider);
            const view=integrationSettings.blank();view.version=next.version;view.updatedAt=next.updatedAt;view.updatedBy=next.updatedBy;
            if(next.provider==='gemini'){view.ai.provider=next.provider;view.ai.geminiApiKey=next.apiKey;view.ai.geminiModel=next.model;}else if(next.provider==='gigachat'){view.ai.provider=next.provider;view.ai.gigachatAuthKey=next.apiKey;view.ai.gigachatModel=next.model;view.ai.gigachatScope=next.scope;}else{view.ai.provider=next.provider;view.ai.openaiApiKey=next.apiKey;view.ai.openaiModel=next.model;view.ai.openaiBaseUrl=next.baseUrl;}
            return response(200,{current:integrationSettings.publicSettings(view,{encryptionReady:true,source:'tenant'})});
          });return json(res,result.status,result.data);
        }
        return fail(res,405,'Метод не поддерживается');
      }
      // Local synthetic adapters are not production tenant integrations.
      if(testOrganizations&&pathname==='/api/manage/integrations')return fail(res,503,'Настройка интеграций недоступна в локальном эксперименте.');
      if(tenantStore&&pathname==='/api/manage/ai-jobs'&&req.method==='GET'){
        const result=await tx((state,user,scope)=>{
          if(user.role!=='manager')return error(403,'Только управляющий может проверять отправки ИИ.');
          if(!scope?.organizationId)return error(503,'Не удалось определить клинику.');
          const items=(Array.isArray(state.jobs)?state.jobs:[]).filter(job=>job?.tenantId===scope.organizationId&&['unknown','failed','dead_letter'].includes(job.stage)).map(job=>{
            const send=state.sends?.[job.sendKey];return {id:job.id,chatId:job.chatId,kind:job.kind||'reply',status:job.stage,reason:job.failureReason||job.handoff?.reason||'',failureCode:job.failureCode||'',attempts:job.generationAttempts||0,sendStatus:send?.status||'',createdAt:job.createdAt||'',updatedAt:job.updatedAt||job.unknownAt||job.deadLetterAt||'',canReconcile:job.stage==='unknown'&&send?.status==='unknown',canRetry:job.stage==='unknown'&&send?.status==='unknown'&&!!tenantAiScheduler};
          }).slice(-100).reverse();return response(200,{items});
        });return json(res,result.status,result.data);
      }
      const tenantAiReview=tenantStore&&pathname.match(new RegExp('^/api/manage/ai-jobs/([A-Za-z0-9_-]{1,100})/reconcile$'));
      if(tenantAiReview&&req.method==='POST'){
        const d=await body(req,1024);if(!d||typeof d!=='object'||Array.isArray(d)||!['sent','not_sent'].includes(d.outcome)||d.outcome==='sent'&&d.confirmSent!==true||d.outcome==='not_sent'&&d.confirmNotSent!==true||Object.keys(d).some(k=>!['outcome','confirmSent','confirmNotSent'].includes(k)))return fail(res,400,'Подтвердите результат проверки в Telegram.');
        const result=await tx((state,user,scope)=>{
          if(user.role!=='manager')return error(403,'Только управляющий может сверять отправки.');
          if(!scope?.organizationId)return error(503,'Не удалось определить клинику.');
          if(d.outcome==='not_sent'&&!tenantAiScheduler)return error(503,'Очередь повторной отправки не запущена. Проверьте конфигурацию worker.');
          const job=state.jobs?.find(row=>row?.id===tenantAiReview[1]&&row.tenantId===scope.organizationId),send=job&&state.sends?.[job.sendKey],c=job&&state.conversations?.[job.chatId];
          if(!job||job.stage!=='unknown'||!send||send.status!=='unknown')return error(409,'Неизвестная отправка уже изменилась. Обновите список.');
          if(!c||typeof send.text!=='string'||!send.text)return error(409,'Данные для сверки неполны. Оставьте диалог на ручной проверке.');
          const at=new Date().toISOString();
          if(d.outcome==='sent'){
            send.reviewedAt=at;send.reviewedBy=user.id;send.reviewOutcome=d.outcome;job.reviewedAt=at;job.reviewedBy=user.id;job.reviewOutcome=d.outcome;
            send.status='sent';send.sentAt=at;job.stage='sent';job.sentAt=at;
            const internalId='reconciled_'+crypto.createHash('sha256').update(scope.organizationId+':'+job.id).digest('hex').slice(0,24);
            if(!c.messages.some(message=>message.id===internalId))c.messages.push({id:internalId,direction:'out',author:job.kind==='notice'?'system':'ai',text:send.text,at,channel:'telegram',deliveryReconciled:true});
          }else{
            const latest=c.messages.filter(message=>message.direction==='in').at(-1)?.id??null;
            if(c.mode!=='waiting'||!c.waitingPaused||latest!==(job.lastInputId??null))return error(409,'После неизвестной отправки диалог изменился. Повтор не поставлен; проверьте его вручную.');
            send.reviewedAt=at;send.reviewedBy=user.id;send.reviewOutcome=d.outcome;job.reviewedAt=at;job.reviewedBy=user.id;job.reviewOutcome=d.outcome;
            send.status='failed';send.failedAt=at;send.manualConfirmedNotSent=true;job.stage='queued';job.retryMode='send';job.retryFromSendKey=job.sendKey;job.nextAttemptAt=Date.now();job.updatedAt=at;delete job.owner;delete job.leaseUntil;
          }
          identity.audit(state,user,'tenant_ai_send_reconciled','conversation',job.chatId);return response(200,{ok:true,status:job.stage});
        });if(result.status===200&&d.outcome==='not_sent')tenantAiScheduler?.tick().catch(()=>{});return json(res,result.status,result.data);
      }
      if(testOrganizations&&pathname==='/api/manage/ai-jobs')return fail(res,503,'Очередь ИИ недоступна в локальном эксперименте.');
      if(scoped&&(pathname==='/api/external-schedule'||pathname.startsWith('/api/external-schedule/')||pathname==='/api/manage/external-schedule'||pathname.startsWith('/api/manage/external-schedule/')))return fail(res,503,'Общее демо-расписание недоступно в многоклиническом режиме.');
      if(req.method==='GET'&&pathname==='/api/auth/me')return json(res,200,await tx((s,u)=>publicSession(identity.publicUser(u))));
      if(req.method==='GET'&&pathname==='/api/manage/integrations'){
        const result=await tx((state,user)=>user.role==='manager'?response(200,{current:integrationSettings.publicSettings(activeIntegrationSettings,{encryptionReady:!!integrationSecretsKey,source:integrationSource})}):error(403,'Только управляющий может настраивать интеграции.'));
        return json(res,result.status,result.data);
      }
      if(req.method==='PUT'&&pathname==='/api/manage/integrations'){
        if(!integrationSecretsKey)return fail(res,503,'Хранилище секретов не включено. Задайте в Render INTEGRATION_SECRETS_KEY из 64 шестнадцатеричных символов и перезапустите сервис.');
        const d=await body(req);if(!Number.isSafeInteger(d.expectedVersion)||!d.settings||typeof d.settings!=='object'||Array.isArray(d.settings))return fail(res,400,'Проверьте настройки и версию.');
        const result=await tx((state,user)=>{
          if(user.role!=='manager')return error(403,'Только управляющий может настраивать интеграции.');
          const stored=state.integrationSettingsCipher||null,current=stored?integrationSettings.decrypt(stored,integrationSecretsKey):state.integrationsDisabledForRestoreDrill===true?integrationSettings.blank():integrationSettings.fromEnvironment(environmentConfig);
          if(current.version!==d.expectedVersion)return error(409,'Настройки изменились. Откройте раздел заново.');
          const merged=integrationSettings.mergeInput(current,d.settings);if(merged.errors.length)return response(400,{error:merged.errors.join(' ')});
          const next=merged.settings;next.version=current.version+1;next.updatedAt=new Date().toISOString();next.updatedBy=user.name;
          const changed=integrationSettings.changedCategories(current,next);
          state.integrationSettingsCipher=integrationSettings.encrypt(next,integrationSecretsKey);delete state.integrationsDisabledForRestoreDrill;
          state.channelHealth||={};for(const channel of changed)if(integrationSettings.CHANNELS.includes(channel))state.channelHealth[channel]={state:'unknown',checkedAt:new Date().toISOString(),issue:'configuration_changed'};
          identity.audit(state,user,'integration_settings_updated','integrations',changed.join(','));
          return response(200,{settings:next});
        });
        if(result.status!==200)return json(res,result.status,result.data);
        try{await applyRuntimeIntegrationSettings(result.data.settings,'crm');}
        catch(_){observability.log('error','integration_settings_apply_failed',{error_type:'internal_error'});return fail(res,500,'Настройки сохранены, но не удалось применить интеграции. Проверьте журнал сервиса.');}
        return json(res,200,{current:integrationSettings.publicSettings(activeIntegrationSettings,{encryptionReady:true,source:integrationSource})});
      }
      if(req.method==='GET'&&pathname==='/api/channels'){
        let tenantBotReady=false;if(tenantStore&&tenantBotRegistry&&typeof tenantBotRegistry.channelReadyForToken==='function'){try{tenantBotReady=await tenantBotRegistry.channelReadyForToken(token);}catch(_){}}
        const result=await tx(state=>({aiAutoReplyEnabled:autoEnabled,items:[['telegram','Telegram'],['vk','VK'],['gmail','Gmail'],['mailru','Mail.ru'],['whatsapp','WhatsApp']].map(([id,label])=>({id,label,configured:tenantStore?id==='telegram'&&tenantBotReady:channelCredentialsConfigured(id),enabled:tenantStore?id==='telegram'&&tenantBotReady:channelConfigured(id),...(id==='telegram'?{transport:tenantStore?tenantBotReady?'bot-api':'none':telegramUser.configured?'user-account':'none'}:{}),health:state.channelHealth?.[id]?.state||'unknown',lastCheckedAt:state.channelHealth?.[id]?.checkedAt||null}))}));return json(res,200,result);
      }
      if(req.method==='POST'&&pathname==='/api/auth/logout'){await tx((s,u)=>{delete s.staffSessions[identity.hash(token)];identity.audit(s,u,'logout','auth','');});return json(res,200,{ok:true});}
      // Local test registry only; it verifies synthetic bot identities and does
      // not configure a real Telegram webhook. Organization comes from session.
      if(testOrganizations&&testBots&&req.method==='POST'&&pathname==='/api/telegram/test-bot'){
        if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
        const d=await body(req);if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==1||typeof d.botToken!=='string')return fail(res,400,'Проверьте данные бота.');
        try{await testBots.connectForToken(token,d.botToken);return json(res,200,{connected:true});}
        catch(e){if(e.message==='unauthorized')return fail(res,401,'Сессия закончилась. Войдите снова.');if(e.message==='forbidden')return fail(res,403,'Только управляющий.');if(e.message==='invalid_bot'||e.message==='bot_verification_failed')return fail(res,400,'Не удалось проверить бота.');if(e.message==='bot_already_connected')return fail(res,409,'Этот бот уже подключён к другой клинике.');if(e.message==='bot_send_pending')return fail(res,409,'Сначала проверьте ожидающие или неизвестные отправки.');if(e.message==='webhook_result_unresolved')return fail(res,409,'Результат настройки webhook ещё не подтверждён.');if(e.message==='webhook_cutover_required')return fail(res,409,'Замена работающего бота пока недоступна: требуется безопасное переключение.');throw e;}
      }
      if(simulatedWebhook&&pathname==='/api/telegram/test-webhook'){
        try{
          if(req.method==='GET')return json(res,200,await testBots.statusForToken(token));
          if(req.method==='POST'){
            if(!limitBootstrap(req))return fail(res,429,'Слишком много попыток.');
            const d=await body(req);if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==1||d.confirmed!==true)return fail(res,400,'Подтвердите настройку.');
            // Fixed synthetic target; never accept an arbitrary client URL.
            return json(res,200,await simulatedWebhook.activate(token,'https://example.invalid',true));
          }
          return fail(res,405,'Метод не поддерживается');
        }catch(e){if(e.message==='unauthorized')return fail(res,401,'Сессия закончилась. Войдите снова.');if(e.message==='forbidden')return fail(res,403,'Только управляющий.');if(e.message==='bot_not_connected')return fail(res,409,'Сначала сохраните тестового бота.');if(e.message==='bot_send_pending'||e.message==='webhook_result_unresolved')return fail(res,409,'Результат предыдущей операции неизвестен; повтор заблокирован.');throw e;}
      }
      if(req.method==='POST'&&pathname==='/api/auth/password'){
        const d=await body(req);if(typeof d.currentPassword!=='string'||Buffer.byteLength(d.currentPassword)>512||typeof d.newPassword!=='string'||d.newPassword.length<8||Buffer.byteLength(d.newPassword)>512)return fail(res,400,'Новый пароль: не менее 8 символов.');
        const previous=actor.password,valid=await identity.passwordMatches(d.currentPassword,previous);if(!valid)return fail(res,403,'Неверный текущий пароль.');const secret=await identity.passwordHash(d.newPassword);
        const result=await tx((s,u)=>{if(u.password.hash!==previous.hash)throw deny(409,'Пароль уже изменён. Войдите снова.');if(!hashOnlyPasswords&&(s.staffPasswordVault||(config.requireDatabase&&u.role!=='manager'))&&!vault.usable(s,vaultKey))throw deny(503,vaultIssue);u.password=secret;u.passwordRevision=identity.random();vault.remove(s,u.id);if(!hashOnlyPasswords&&u.role!=='manager'&&vaultKey)vault.put(s,vaultKey,u,d.newPassword);identity.revoke(s,u.id);identity.audit(s,u,'password_changed','staff',u.id);return {ok:true};});return json(res,200,result);
      }
      if(req.method==='GET'&&pathname==='/api/staff')return json(res,200,await tx(s=>Object.values(s.staffUsers).map(u=>({id:u.id,name:u.name,role:u.role,active:u.active}))));
      if(req.method==='GET'&&pathname==='/api/manage/staff'){const r=await tx((s,u)=>u.role==='manager'?{users:Object.values(s.staffUsers).map(identity.publicUser).map(staffAccount),vaultReady:hashOnlyPasswords||vault.usable(s,vaultKey),hashOnlyPasswords}:null);return r?json(res,200,r):fail(res,403,'Только управляющий.');}
      if(req.method==='POST'&&pathname==='/api/manage/staff'){
        const d=await body(req),problem=identity.credentials(d.login,d.name,d.password);if(problem||!validStaffRole(d.role))return fail(res,400,problem||'Укажите роль.');const secret=await identity.passwordHash(d.password);
        const r=await tx((s,u)=>{if(u.role!=='manager')return {error:'Только управляющий.'};if(!hashOnlyPasswords&&(s.staffPasswordVault||(config.requireDatabase&&d.role!=='manager'))&&!vault.usable(s,vaultKey))throw deny(503,vaultIssue);const result=identity.create(s,{...d,secret},u,{allowOperator:restrictedRolesEnabled,restrictManagerTasks:restrictedRolesEnabled});if(!hashOnlyPasswords&&!result.error&&d.role!=='manager'&&vaultKey)vault.put(s,vaultKey,s.staffUsers[result.user.id],d.password);if(result.user)result.user=staffAccount(result.user);return result;});return r.error?fail(res,actor.role==='manager'?400:403,r.error):json(res,200,r);
      }
      if(req.method==='GET'&&pathname==='/api/manage/staff-credentials'){
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий.');if(!hashOnlyPasswords&&!vault.usable(s,vaultKey))return error(503,vaultIssue);const users=Object.values(s.staffUsers).filter(x=>x.role!=='manager').map(x=>({...staffAccount(identity.publicUser(x)),exportPassword:hashOnlyPasswords?null:vault.get(s,vaultKey,x)}));identity.audit(s,u,'staff_credentials_exported','staff','');return response(200,{users,hashOnlyPasswords});});return json(res,r.status,r.data);
      }
      if(req.method==='POST'&&pathname==='/api/manage/staff-batch'){
        if(actor.role!=='manager')return fail(res,403,'Только управляющий.');const d=await body(req);
        if(!d||typeof d.requestId!=='string'||!/^[a-f0-9]{32}$/.test(d.requestId)||!Array.isArray(d.changes)||d.changes.length>100||!(d.create===null||typeof d.create==='object'&&!Array.isArray(d.create)))return fail(res,400,'Проверьте изменения сотрудников.');
        const seen=new Set();for(const x of d.changes){if(!x||!identity.VALID_ID.test(x.id)||seen.has(x.id)||!(x.role===undefined||validStaffRole(x.role))||!(x.expectedRole===undefined||validStaffRole(x.expectedRole))||(x.role!==undefined&&x.expectedRole===undefined)||(x.password!==undefined&&(typeof x.password!=='string'||x.password.length<8||Buffer.byteLength(x.password)>512||!(x.expectedPasswordRevision===null||typeof x.expectedPasswordRevision==='string')))||(x.role===undefined&&x.password===undefined))return fail(res,400,'Проверьте изменения сотрудников и пароли (не менее 8 символов).');seen.add(x.id);}
        if(d.create){const issue=identity.credentials(d.create.login,d.create.name,d.create.password);if(issue||!validStaffRole(d.create.role))return fail(res,400,issue||'Укажите роль.');if(d.create.role==='manager'&&seen.has(actor.id))return fail(res,400,'Сначала отдельно сохраните свои данные, затем создайте управляющего — его доступ нужно скачать до выхода.');}
        const digest=crypto.createHmac('sha256',token).update(JSON.stringify(d)).digest('hex'),receiptKey=identity.hash(d.requestId);
        const prepared=[];for(const x of d.changes)prepared.push({...x,secret:x.password!==undefined?await identity.passwordHash(x.password):undefined});const createSecret=d.create?await identity.passwordHash(d.create.password):null;
        const r=await tx((s,u)=>{
          if(u.role!=='manager')throw deny(403,'Только управляющий.');s.staffBatchReceipts||={};const old=s.staffBatchReceipts[receiptKey];if(old){if(old.actorId!==u.id||old.digest!==digest)throw deny(409,'Запрос уже использован для других изменений.');return restrictedRolesEnabled?{created:old.result.created?staffAccount(old.result.created):null,updated:(old.result.updated||[]).map(staffAccount),selfChanged:old.result.selfChanged===true}:old.result;}
          const now=Date.now();for(const [id,receipt] of Object.entries(s.staffBatchReceipts))if(receipt.at<now-86400000)delete s.staffBatchReceipts[id];if(Object.keys(s.staffBatchReceipts).length>=1000)throw deny(429,'Слишком много операций. Повторите позднее.');
          if(!hashOnlyPasswords&&d.create&&d.create.role!=='manager'&&!vault.usable(s,vaultKey))throw deny(503,vaultIssue);
          let created=null;if(d.create){const made=identity.create(s,{...d.create,secret:createSecret},u,{allowOperator:restrictedRolesEnabled,restrictManagerTasks:restrictedRolesEnabled});if(made.error)throw deny(409,made.error);created=made.user;if(!hashOnlyPasswords&&d.create.role!=='manager')vault.put(s,vaultKey,s.staffUsers[created.id],d.create.password);}
          const updated=[];for(const x of prepared.sort((a,b)=>(a.id===u.id)-(b.id===u.id))){if(restrictedRolesEnabled&&x.id===u.id&&x.role!==undefined&&x.role!==u.role)throw deny(403,'Нельзя изменить собственную роль.');const target=s.staffUsers[x.id];if(!hashOnlyPasswords&&(x.secret||(target?.role!=='manager'&&x.role==='manager'))&&(s.staffPasswordVault||(config.requireDatabase&&x.secret&&(x.role||target?.role)!=='manager'))&&!vault.usable(s,vaultKey))throw deny(503,vaultIssue);const result=identity.setupRoles(s,u,x.id,{role:x.role,secret:x.secret,expectedRole:x.expectedRole,expectedPasswordRevision:x.expectedPasswordRevision},{allowOperator:restrictedRolesEnabled,restrictManagerTasks:restrictedRolesEnabled});if(result.error)throw deny(result.status,result.error);if(x.secret||target.role==='manager')vault.remove(s,target.id);if(!hashOnlyPasswords&&x.secret&&target.role!=='manager'&&vaultKey)vault.put(s,vaultKey,target,x.password);updated.push(result.user);}
          const result={created:created?staffAccount(created):null,updated:updated.map(staffAccount),selfChanged:prepared.some(x=>x.id===u.id)};s.staffBatchReceipts[receiptKey]={actorId:u.id,digest,at:now,result};return result;
        });return json(res,200,r);
      }
      const staffMatch=pathname.match(/^\/api\/manage\/staff\/(u_[a-f0-9]{32})$/);
      if(req.method==='DELETE'&&staffMatch){const d=await body(req);const r=await tx((s,u)=>{const result=identity.removeStaff(s,u,staffMatch[1],d.confirmed,{restrictManagerTasks:restrictedRolesEnabled});if(!result.error){vault.remove(s,staffMatch[1]);if(result.replacement)result.replacement=staffAccount(result.replacement);}return result;});return r.error?fail(res,r.status,r.error):json(res,200,r);}
      if(req.method==='POST'&&staffMatch){const d=await body(req);if(d.password!==undefined&&(typeof d.password!=='string'||d.password.length<8||Buffer.byteLength(d.password)>512))return fail(res,400,'Пароль: не менее 8 символов.');const secret=d.password!==undefined?await identity.passwordHash(d.password):undefined;
        const r=await tx((s,u)=>{if(restrictedRolesEnabled&&staffMatch[1]===u.id&&d.role!==undefined&&d.role!==u.role)return {status:403,error:'Нельзя изменить собственную роль.'};const target=s.staffUsers[staffMatch[1]];if(!hashOnlyPasswords&&u.role==='manager'&&(secret||(target?.role!=='manager'&&d.role==='manager'))&&(s.staffPasswordVault||(config.requireDatabase&&secret&&(d.role||target?.role)!=='manager'))&&!vault.usable(s,vaultKey))throw deny(503,vaultIssue);const result=identity.setupRoles(s,u,staffMatch[1],{role:d.role,active:d.active,name:d.name,secret,expectedRole:d.expectedRole,expectedPasswordRevision:d.expectedPasswordRevision},{allowOperator:restrictedRolesEnabled,restrictManagerTasks:restrictedRolesEnabled});if(!result.error&&target){if(secret||target.role==='manager')vault.remove(s,target.id);if(!hashOnlyPasswords&&secret&&target.role!=='manager'&&vaultKey)vault.put(s,vaultKey,target,d.password);}if(result.user)result.user=staffAccount(result.user);return result;});return r.error?fail(res,r.status,r.error):json(res,200,r);}
      if(req.method==='GET'&&pathname==='/api/manage/audit'){const r=await tx((s,u)=>u.role==='manager'?s.audit.slice(-500).reverse():null);return r?json(res,200,{items:r}):fail(res,403,'Только управляющий.');}
      if(req.method==='POST'&&pathname==='/api/auth/preferences'){const d=await body(req),allowed=['name','phone','age','gender','channel','admin','doctor','stage','bonuses','nps','nospam','inclinic','plan','note'];if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).some(k=>!allowed.includes(k)||typeof d[k]!=='boolean'))return fail(res,400,'Проверьте настройки.');const result=await tx((s,u)=>{u.preferences={...d};identity.audit(s,u,'preferences_updated','staff',u.id);return identity.publicUser(u);});return json(res,200,{user:result});}

      if(req.method==='GET'&&pathname==='/api/manage/ai-settings'){
        const data=await tx((s,u)=>u.role==='manager'?{current:aiSettings.current(s),versions:aiSettings.history(s)}:null);return data?json(res,200,data):fail(res,403,'Только управляющий может изменять настройки ИИ.');
      }
      if(req.method==='POST'&&pathname==='/api/manage/ai-settings/preview'){
        const d=await body(req);if(typeof d.sample!=='string'||d.sample.length>500||!Number.isSafeInteger(d.expectedVersion))return fail(res,400,'Проверьте пример и версию.');
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий может изменять настройки ИИ.');if(aiSettings.current(s).version!==d.expectedVersion)return error(409,'Настройки изменились. Откройте их заново.');
          const checked=aiSettings.validate(d.config,s,{restrictManagerTasks:restrictedRolesEnabled});if(checked.errors.length)return response(200,{valid:false,errors:checked.errors});s.aiSettingsPreviews||={};s.aiSettingsPreviews[u.id]={digest:aiSettings.digest(checked.config),base:d.expectedVersion,at:Date.now()};
          return response(200,{valid:true,config:checked.config,preview:aiSettings.preview(checked.config,d.sample),warnings:['Проверка правил и шаблонов не вызывает модель и не гарантирует качество её ответа.','Встроенные ограничения и сценарии имеют приоритет. Сведения клиники нужно проверять вручную.']});});return json(res,r.status,r.data);
      }
      if(req.method==='PUT'&&pathname==='/api/manage/ai-settings'){
        const d=await body(req);if(!Number.isSafeInteger(d.expectedVersion)||!(d.restoredFrom===null||Number.isSafeInteger(d.restoredFrom)))return fail(res,400,'Проверьте версию настроек.');
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий может изменять настройки ИИ.');const current=aiSettings.current(s);if(current.version!==d.expectedVersion)return error(409,'Настройки изменились. Откройте их заново.');
          const checked=aiSettings.validate(d.config,s,{restrictManagerTasks:restrictedRolesEnabled});if(checked.errors.length)return error(400,checked.errors.join(' '));const digest=aiSettings.digest(checked.config),p=s.aiSettingsPreviews?.[u.id];
          if(!p||p.base!==current.version||p.digest!==digest||Date.now()-p.at<0||Date.now()-p.at>600000)return error(409,'Сначала повторно проверьте эти настройки.');
          if(d.restoredFrom!==null){const old=aiSettings.history(s).find(v=>v.version===d.restoredFrom);if(!old||aiSettings.digest(old.config)!==digest)return error(400,'Восстанавливаемая версия отличается от проверенных настроек.');}
          const next={version:current.version+1,config:checked.config,savedAt:new Date().toISOString(),savedBy:u.name,savedById:u.id,restoredFrom:d.restoredFrom};if(!s.aiSettingsVersions?.length)s.aiSettingsVersions=[aiSettings.baseline()];s.aiSettingsVersions.push(next);delete s.aiSettingsPreviews[u.id];identity.audit(s,u,d.restoredFrom===null?'ai_settings_published':'ai_settings_restored','ai_settings',String(next.version));return response(200,{current:next});});return json(res,r.status,r.data);
      }

      if(req.method==='GET'&&pathname==='/api/availability/status'){
        const result=await tx((s,u)=>['administrator','curator','manager'].includes(u.role)?response(200,availability.status(s)):error(403,'Нет прав на просмотр расписания.'));
        return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&pathname==='/api/manage/availability/import'){
        const d=await body(req,availability.MAX_CSV_BYTES*2+16*1024);if(!d||typeof d.csv!=='string'||Object.keys(d).length!==1)return fail(res,400,'Загрузите CSV по шаблону.');
        const result=await tx((s,u)=>{
          if(u.role!=='manager')return error(403,'Загружать расписание может только управляющий.');
          try{const meta=availability.importCsv(s,d.csv,u);identity.audit(s,u,'manual_availability_imported','availability',String(meta.rowCount));return response(200,meta);}
          catch(e){if(e instanceof availability.AvailabilityError)return error(400,e.message);throw e;}
        });return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&pathname==='/api/assistant/availability/search'){
        const d=await body(req);const result=await tx((s,u)=>{
          if(!['administrator','curator','manager'].includes(u.role))return error(403,'Нет прав на просмотр расписания.');
          try{const found=availability.search(s,d);identity.audit(s,u,'manual_availability_search','availability',typeof d?.from==='string'&&typeof d?.to==='string'?`${d.from}..${d.to}`:'');return response(200,found);}
          catch(e){if(e instanceof availability.AvailabilityError)return error(400,e.message);throw e;}
        });return json(res,result.status,result.data);
      }
      const scheduleViewRoles=['administrator','curator','manager'];
      const sendExternalScheduleError=e=>{
        if(!(e instanceof ExternalScheduleError))throw e;
        return json(res,e.status,{error:e.message,code:e.code,...(e.unknownOutcome?{unknownOutcome:true}:{})});
      };
      const requireScheduleManager=()=>tx((s,u)=>u.role==='manager'?{id:u.id}:null);
      const auditScheduleMutation=async(action,userId)=>{
        try{return await tx((s,u)=>{if(u.role!=='manager'||u.id!==userId)return false;identity.audit(s,u,action,'external_demo_schedule','');return true;});}
        catch(_){return false;}
      };
      if(req.method==='GET'&&pathname==='/api/external-schedule/catalog'){
        const access=await tx((s,u)=>scheduleViewRoles.includes(u.role)?response(200,externalSchedule.getCatalog()):error(403,'Нет прав на просмотр расписания.'));
        return json(res,access.status,access.data);
      }
      if(req.method==='GET'&&pathname==='/api/external-schedule'){
        const access=await tx((s,u)=>scheduleViewRoles.includes(u.role)?response(200,null):error(403,'Нет прав на просмотр расписания.'));
        if(access.status!==200)return json(res,access.status,access.data);
        try{return json(res,200,await externalSchedule.getSchedule());}catch(e){return sendExternalScheduleError(e);}
      }
      if(req.method==='POST'&&pathname==='/api/manage/external-schedule'){
        const d=await body(req,16*1024),keys=['date','employeeId','start','si','ui'];
        if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==keys.length||Object.keys(d).some(key=>!keys.includes(key)))return fail(res,400,'Передавайте только дату, ID сотрудника, время и коды услуги. Данные пациента не принимаются.');
        const manager=await requireScheduleManager();if(!manager)return fail(res,403,'Создавать и менять записи может только управляющий.');
        try{const result=await externalSchedule.createVisit(d),auditRecorded=await auditScheduleMutation('external_demo_schedule_visit_created',manager.id);return json(res,201,{...result,auditRecorded});}
        catch(e){return sendExternalScheduleError(e);}
      }
      const externalScheduleVisitPath=pathname.match(/^\/api\/manage\/external-schedule\/([^/]+)$/);
      if(req.method==='PUT'&&externalScheduleVisitPath){
        const d=await body(req,16*1024),keys=['date','employeeId','start','si','ui'];
        if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==keys.length||Object.keys(d).some(key=>!keys.includes(key)))return fail(res,400,'Передавайте только дату, ID сотрудника, время и коды услуги. Данные пациента не принимаются.');
        const manager=await requireScheduleManager();if(!manager)return fail(res,403,'Создавать и менять записи может только управляющий.');
        let id;try{id=decodeURIComponent(externalScheduleVisitPath[1]);}catch(_){return fail(res,400,'Некорректный ID записи.');}
        try{const result=await externalSchedule.updateVisit(id,d),auditRecorded=await auditScheduleMutation('external_demo_schedule_visit_updated',manager.id);return json(res,200,{...result,auditRecorded});}
        catch(e){return sendExternalScheduleError(e);}
      }
      if(req.method==='DELETE'&&externalScheduleVisitPath){
        const d=await body(req,1024);if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length)return fail(res,400,'Удаление не принимает данные пациента или другие поля.');
        const manager=await requireScheduleManager();if(!manager)return fail(res,403,'Удалять записи может только управляющий.');
        let id;try{id=decodeURIComponent(externalScheduleVisitPath[1]);}catch(_){return fail(res,400,'Некорректный ID записи.');}
        try{const result=await externalSchedule.deleteVisit(id),auditRecorded=await auditScheduleMutation('external_demo_schedule_visit_deleted',manager.id);return json(res,200,{...result,auditRecorded});}
        catch(e){return sendExternalScheduleError(e);}
      }
      if(req.method==='POST'&&pathname==='/api/assistant/command'){
        const d=await body(req);if(!d||typeof d.text!=='string'||!d.text.trim()||d.text.length>500)return fail(res,400,'Введите запрос длиной до 500 символов.');
        const action=staffAssistant.intent(d.text);
        if(action.kind==='help')return json(res,200,{type:'help',message:'Я умею искать пациента по имени или телефону, показывать ваши открытые задачи, искать окна из ручной CSV-выгрузки расписания, готовить задачу и кратко пересказывать выбранный диалог.'});
        if(action.kind==='search'){
          if(!action.query)return json(res,200,{type:'help',message:'Укажите имя или телефон, например: «Найди пациента Иван».'});
          if(action.query.length>100)return fail(res,400,'Слишком длинный запрос поиска.');
          return json(res,200,{type:'search',query:action.query,items:await tx(s=>patientSearch.search(s,action.query))});
        }
        if(action.kind==='tasks'){
          const items=await tx((s,u)=>manual.list(s,u).tasks.filter(t=>!t.done&&t.assigneeUserId===u.id).map(t=>({id:t.id,title:t.title,patientId:t.patientId,patient:t.patient,dueAt:t.dueAt,due:t.due})).slice(0,100));
          return json(res,200,{type:'tasks',items});
        }
        if(action.kind==='availability'){
          const result=await tx((s,u)=>{
            if(!['administrator','curator','manager'].includes(u.role))return response(403,{error:'Нет прав на просмотр расписания.'});
            identity.audit(s,u,'manual_availability_search_opened','availability','');
            return response(200,{type:'availability_form',schedule:availability.status(s)});
          });return json(res,result.status,result.data);
        }
        if(tenantStore)return fail(res,503,'Обработка переписки ИИ пока недоступна в многоклиническом режиме.');
        if(typeof d.chatId!=='string'||!conversationRef.validConversationId(d.chatId))return fail(res,400,'Для пересказа или задачи сначала откройте диалог.');
        if(ai.configError)return fail(res,503,ai.configError);
        const capture=await tx((s,u)=>{const c=s.conversations[d.chatId];if(!c)return error(404,'Диалог не найден.');if(!c.messages.length)return error(400,'В выбранном диалоге пока нет сообщений.');
          const now=Date.now();s.staffAssistantLimits||={};for(const [id,items] of Object.entries(s.staffAssistantLimits))if(!items.some(t=>now-t<60000))delete s.staffAssistantLimits[id];const list=(s.staffAssistantLimits[u.id]||[]).filter(t=>now-t<60000);if(list.length>=6)return error(429,'Слишком много запросов к ИИ. Подождите минуту.');list.push(now);s.staffAssistantLimits[u.id]=list;
          identity.audit(s,u,'staff_assistant_context_requested','conversation',d.chatId);return response(200,{...staffAssistant.extract(c),chatName:c.name||'Telegram',chatId:d.chatId});});
        if(capture.status!==200)return json(res,capture.status,capture.data);
        let generated;try{generated=await ai.staffAssist(action.kind,capture.data.history);}catch(e){return fail(res,502,aiFailureReason(e,config.aiProvider));}
        const result=await tx((s,u)=>{const c=s.conversations[capture.data.chatId];if(!c||staffAssistant.digestMessages(c)!==capture.data.digest)return error(409,'Переписка изменилась во время подготовки. Повторите запрос.');
          if(action.kind==='summary')return response(200,{type:'summary',summary:generated.summary,chatId:c.id,chatName:c.name||channelName(c.channel||'telegram'),channel:c.channel||'telegram',messageCount:capture.data.count,truncated:capture.data.truncated});
          if(!generated.needsAction)return response(200,{type:'no_proposal',message:'В выбранном фрагменте не найдено конкретного организационного действия. Проверьте переписку и при необходимости создайте задачу вручную.'});
          const now=Date.now(),secret=crypto.randomBytes(32).toString('base64url'),key=identity.hash(secret);s.staffAssistantProposals||={};for(const [id,p] of Object.entries(s.staffAssistantProposals))if(p.expiresAt<=now)delete s.staffAssistantProposals[id];
          s.staffAssistantProposals[key]={ownerId:u.id,chatId:c.id,digest:capture.data.digest,taskId:'t_'+crypto.randomUUID().replaceAll('-',''),expiresAt:now+15*60*1000};identity.audit(s,u,'staff_assistant_proposal_prepared','conversation',c.id);
          return response(200,{type:'proposal',proposalId:secret,title:generated.title,chatId:c.id,chatName:c.name||channelName(c.channel||'telegram'),channel:c.channel||'telegram',defaultAssignee:u.id,messageCount:capture.data.count,truncated:capture.data.truncated});});return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&pathname==='/api/assistant/proposals/confirm'){
        const d=await body(req);if(!d||d.reviewed!==true||typeof d.proposalId!=='string'||!/^[a-zA-Z0-9_-]{43}$/.test(d.proposalId)||typeof d.title!=='string'||!d.title.trim()||d.title.length>160||typeof d.assigneeUserId!=='string'||!(d.dueAt===null||typeof d.dueAt==='string'))return fail(res,400,'Проверьте задачу и подтвердите её создание.');
        const result=await tx((s,u)=>{const p=s.staffAssistantProposals?.[identity.hash(d.proposalId)];if(!p||p.ownerId!==u.id)return error(404,'Предложение не найдено.');if(p.expiresAt<=Date.now())return error(410,'Предложение устарело. Подготовьте задачу заново.');
          if(p.created)return response(409,{error:'Задача по этому предложению уже создана.',code:'already_created',taskId:p.taskId});
          const c=s.conversations[p.chatId];if(!c||staffAssistant.digestMessages(c)!==p.digest)return error(409,'Переписка изменилась. Подготовьте задачу заново.');
          const task={title:d.title.trim(),patientId:conversationRef.reference(c),assigneeUserId:d.assigneeUserId,assignee:'',dueAt:d.dueAt,due:d.dueAt||'без срока',done:false,source:'Помощник · '+channelName(c.channel||'telegram')};
          const saved=manual.save(s,'task',p.taskId,{record:task,expectedVersion:null},u,{restrictManagerTasks:restrictedRolesEnabled});if(saved.status!==200)return saved;p.created=true;identity.audit(s,u,'staff_assistant_task_confirmed','task',p.taskId);return response(200,{task:saved.data.record});});return json(res,result.status,result.data);
      }

      if(restrictedRolesEnabled&&req.method==='GET'&&pathname==='/api/manage/overview'){
        const r=await tx((s,u)=>u.role==='manager'?response(200,managementOverview.withheld()):error(403,'Только управляющий.'));return json(res,r.status,r.data);
      }
      if(restrictedRolesEnabled&&pathname==='/api/manage/finance'&&['GET','PUT'].includes(req.method)){
        const payload=req.method==='PUT'?await body(req):null,period=new URL(req.url,'http://localhost').searchParams.get('period');
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий.');const result=req.method==='GET'?managementFinance.read(s,period):managementFinance.save(s,payload,u);return result.status===200?response(200,result.data):error(result.status,result.error);});return json(res,r.status,r.data);
      }
      if(restrictedRolesEnabled&&req.method==='GET'&&pathname==='/api/operator/tasks'){
        const r=await tx((s,u)=>{if(u.role!=='operator')return error(403,'Только оператор.');return response(200,{items:Object.values(s.manualTasks||{}).filter(t=>t.assigneeUserId===u.id).map(restrictedRoles.operatorTask)});});return json(res,r.status,r.data);
      }
      const operatorTaskMatch=restrictedRolesEnabled&&pathname.match(/^\/api\/operator\/tasks\/(t_[a-f0-9]{32})\/complete$/);
      if(operatorTaskMatch&&req.method==='POST'){
        const d=await body(req);if(!d||typeof d.done!=='boolean'||!Number.isSafeInteger(d.expectedVersion)||Object.keys(d).some(k=>!['done','expectedVersion'].includes(k)))return fail(res,400,'Проверьте данные задачи.');
        const r=await tx((s,u)=>{if(u.role!=='operator')return error(403,'Только оператор.');const task=s.manualTasks?.[operatorTaskMatch[1]];if(!task||task.assigneeUserId!==u.id)return error(404,'Задача не найдена.');if(task.version!==d.expectedVersion)return error(409,'Задача изменилась. Откройте её заново.');if(task.done!==d.done){task.done=d.done;task.version++;identity.audit(s,u,'operator_task_status_changed','task',task.id);}return response(200,{task:restrictedRoles.operatorTask(task)});});return json(res,r.status,r.data);
      }
      if(req.method==='GET'&&pathname==='/api/patients/search'){
        const q=new URL(req.url,'http://localhost').searchParams.get('q')||'';if(q.length>100)return fail(res,400,'Слишком длинный запрос.');
        return json(res,200,{items:await tx(s=>patientSearch.search(s,q))});
      }
      if(req.method==='GET'&&pathname==='/api/manual')return json(res,200,await tx((s,u)=>({...manual.list(s,u),user:identity.publicUser(u)})));
      if(req.method==='POST'&&pathname==='/api/manual/import'){const data=await body(req),result=await tx(state=>manual.importOne(state,data,actor));return json(res,result.status,result.data);}
      const manualMatch=pathname.match(/^\/api\/manual\/(patients|tasks)\/((?:p|t)_[a-f0-9]{32})$/);
      if(req.method==='PUT'&&manualMatch){const data=await body(req),kind=manualMatch[1]==='patients'?'patient':'task';const result=await tx((state,u)=>{if(data?.personalVisibility!==undefined){if(kind!=='patient')return error(400,'Настройки доступны только для карточки.');const problem=personalCardVisibility.validate(data.personalVisibility,u);if(problem)return error(problem.startsWith('Недостаточно')?403:400,problem);}const saved=manual.save(state,kind,manualMatch[2],data,u,{restrictManagerTasks:restrictedRolesEnabled});if(saved.status===200&&data?.personalVisibility!==undefined){personalCardVisibility.apply(u,manualMatch[2],data.personalVisibility);identity.audit(state,u,'preferences_updated','staff',u.id);saved.data.user=identity.publicUser(u);saved.data.personalVisibilityApplied=true;}return saved;});return json(res,result.status,result.data);}
      if(testOrganizations&&testBots&&req.method==='GET'&&pathname==='/api/telegram/uncertain-sends'){
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий.');const items=Object.entries(s.sends).filter(([,x])=>['experimental_manual','experimental_auto'].includes(x?.kind)&&(['pending','unknown'].includes(x.status))&&!x.reviewedAt).map(([requestId,x])=>({requestId,chatId:x.chatId,status:x.status,at:x.at})).slice(0,100);return response(200,{items});});return json(res,r.status,r.data);
      }
      const reviewSend=testOrganizations&&testBots&&pathname.match(/^\/api\/telegram\/uncertain-sends\/([a-zA-Z0-9_-]{16,100})\/review$/);
      if(reviewSend&&req.method==='POST'){
        const d=await body(req);if(d?.reviewed!==true)return fail(res,400,'Сначала проверьте отправку в Telegram.');
        const r=await tx((s,u)=>{if(u.role!=='manager')return error(403,'Только управляющий.');const item=s.sends[reviewSend[1]];if(!item||!['experimental_manual','experimental_auto'].includes(item.kind)||item.status!=='unknown')return error(404,'Неизвестная отправка не найдена.');if(!item.reviewedAt){item.reviewedAt=new Date().toISOString();item.reviewedBy=u.id;identity.audit(s,u,'experimental_send_reviewed','conversation',item.chatId||'');}return response(200,{ok:true});});return json(res,r.status,r.data);
      }
      if(req.method==='GET'&&pathname==='/api/telegram/conversations'){
        let tenantBotReady=false;if(tenantStore&&tenantBotRegistry){try{tenantBotReady=await tenantBotRegistry.channelReadyForToken(token);}catch(_){}}
        const result=await tx((state,_user,scope)=>Object.values(state.conversations).map(c=>({id:c.id,channel:c.channel||'telegram',channelReference:conversationRef.reference(c),channelConfigured:tenantStore?(c.channel||'telegram')==='telegram'&&tenantBotReady:channelConfigured(c.channel||'telegram'),aiConfigured:tenantStore?tenantProviderConfigured(state,scope):!ai.configError,name:c.name,mode:initial(c).mode,reason:c.handoff?.reason||'',latest:c.messages.at(-1)?.at||null,preview:c.messages.at(-1)?.text||''})).sort((a,b)=>String(b.latest).localeCompare(String(a.latest))));return json(res,200,{items:result});
      }
      const match=pathname.match(/^\/api\/telegram\/conversations\/(-?\d{1,20}|(?:vk|wa)_-?\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})(?:\/(patient|send|take|resume|assign))?$/);if(!match)return fail(res,404,'Не найдено');
      const id=match[1],action=match[2];
      if(tenantStore&&req.method==='POST'&&action==='send')return fail(res,503,'Ручная отправка сообщения пока недоступна в многоклиническом режиме.');
      let testChatBotReady=false,tenantChatBotReady=false;
      if(tenantStore&&tenantBotRegistry&&((req.method==='GET'&&!action)||(req.method==='POST'&&action==='resume'))){try{tenantChatBotReady=await tenantBotRegistry.channelReadyForToken(token);}catch(e){if(e.message==='unauthorized')throw deny(401,'Сессия закончилась. Войдите снова.');}}
      if(testSimulatedAuto&&((req.method==='GET'&&!action)||(req.method==='POST'&&action==='resume'))){
        try{const orgId=await testOrganizations.organizationForToken(token);testChatBotReady=!!await testBots.credentials(orgId);}
        catch(e){if(e.message==='unauthorized')throw deny(401,'Сессия закончилась. Войдите снова.');throw e;}
      }
      if(req.method==='GET'&&!action){const result=await tx((state,u,scope)=>{const c=state.conversations[id];if(!c)return error(404,'Чат не найден');const channel=c.channel||'telegram',channelReference=conversationRef.reference(c),channelReady=tenantStore?channel==='telegram'&&tenantChatBotReady:channelAvailable(channel,testChatBotReady),aiConfigured=tenantStore?tenantProviderConfigured(state,scope):testSimulatedAuto||!ai.configError,waitingAiActive=!!(autoEnabled&&channelReady&&aiConfigured&&c.mode==='waiting'&&!c.waitingPaused);if(restrictedRolesEnabled&&u.role==='operator')return response(200,restrictedRoles.operatorConversation(c,u,autoEnabled,waitingAiActive,channelReady,aiConfigured));return response(200,{id:c.id,channel,channelReference,channelConfigured:channelReady,aiConfigured,name:c.name,messages:c.messages,mode:initial(c).mode,handoff:c.handoff,autoEnabled,waitingAiActive,...telegramPatient.view(c,u),patientReference:channelReference,patientVersion:Number.isSafeInteger(c.patientVersion)?c.patientVersion:0,patientSources:c.patientSources||{},assigneeUserId:c.assigneeUserId||'',user:identity.publicUser(u),possibleDuplicates:patientSearch.duplicates(state,c.patient?.phone,channelReference)});});return json(res,result.status,result.data);}
      if(req.method==='POST'&&action==='assign'){const d=await body(req);if(typeof d.assigneeUserId!=='string')return fail(res,400,'Выберите сотрудника.');const r=await tx((s,u)=>{const c=s.conversations[id];if(!c)return error(404,'Чат не найден');if(d.assigneeUserId&&(!identity.VALID_ID.test(d.assigneeUserId)||!s.staffUsers[d.assigneeUserId]?.active))return error(400,'Выберите активного сотрудника.');if(restrictedRolesEnabled&&d.assigneeUserId!==c.assigneeUserId&&s.staffUsers[d.assigneeUserId]?.role==='manager')return error(400,'Управляющему нельзя назначить работу с диалогом.');c.assigneeUserId=d.assigneeUserId;identity.audit(s,u,'conversation_assigned','conversation',id);return response(200,{ok:true});});return json(res,r.status,r.data);}
      if(req.method==='POST'&&['take','resume'].includes(action)){
        const result=await tx((state,_user,scope)=>{const c=state.conversations[id];if(!c)return error(404,'Чат не найден');
          const tenantResumeReady=tenantStore?(c.channel||'telegram')==='telegram'&&!!tenantAiScheduler&&tenantChatBotReady&&tenantProviderConfigured(state,scope):false;
          if(action==='resume'&&(tenantStore?!tenantResumeReady:!channelAvailable(c.channel||'telegram',testChatBotReady)||(!testSimulatedAuto&&ai.configError)))return error(503,tenantStore?'Автоответ недоступен: проверьте Telegram-бота, настройки ИИ и работу tenant worker.':testSimulatedAuto?'Тестовый бот не подключён.':ai.configError||'Настройте ИИ и включите готовый канал для автоответа.');
          if(state.jobs.some(j=>j.chatId===id&&(j.stage==='sending'||(action==='resume'&&j.stage==='generating'))))return error(409,'Завершается предыдущее действие; обновите чат через несколько секунд.');
          delete c.intake;delete c.awaitingContactReply;delete c.waitingPaused;c.modeVersion=(c.modeVersion||0)+1;state.jobs.filter(j=>j.chatId===id&&j.stage==='queued').forEach(j=>j.stage='done');
          if(action==='resume'){c.mode='ai';c.handoff=null;}else{c.mode='assigned';if(!c.handoff)c.handoff={reason:'Сотрудник взял диалог в работу',summary:shortContext(c),at:new Date().toISOString()};}identity.audit(state,actor,action==='take'?'conversation_taken':'conversation_resumed','conversation',id);return response(200,{ok:true});});return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&action==='patient'){
        const data=await body(req);const result=await tx((state,u)=>{if(data?.personalVisibility!==undefined){const issue=personalCardVisibility.validate(data.personalVisibility,u);if(issue)return error(issue.startsWith('Недостаточно')?403:400,issue);}const problem=telegramPatient.validate(data,u);if(problem)return error(problem.startsWith('Недостаточно')?403:400,problem);const c=state.conversations[id];if(!c)return error(404,'Чат не найден');
          const version=Number.isSafeInteger(c.patientVersion)?c.patientVersion:0;if(data.expectedVersion!==version)return error(409,'Карточка изменилась. Закройте окно и откройте заново, чтобы не потерять новые данные.');
          if(data.assigneeUserId!==undefined){if(data.expectedAssigneeUserId!==(c.assigneeUserId||''))return error(409,'Ответственный изменился. Закройте окно и откройте заново.');if(data.assigneeUserId&&(!state.staffUsers?.[data.assigneeUserId]?.active)&&(data.assigneeUserId!==(c.assigneeUserId||'')))return error(400,'Выберите активного сотрудника.');if(restrictedRolesEnabled&&data.assigneeUserId!==(c.assigneeUserId||'')&&state.staffUsers?.[data.assigneeUserId]?.role==='manager')return error(400,'Управляющему нельзя назначить работу с диалогом.');}
          const next={...(c.patient||{}),...Object.fromEntries(telegramPatient.core.map(k=>[k,data[k].trim()]))};const changed=telegramPatient.core.filter(k=>(c.patient?.[k]||'')!==next[k]);
          if(patientSearch.phoneKey(next.phone)!==patientSearch.phoneKey(c.patient?.phone)){const matches=patientSearch.duplicates(state,next.phone,conversationRef.reference(c));if(matches.length&&!patientSearch.acknowledged(matches,data.acknowledgedDuplicates))return response(409,{error:'Найдены карточки с таким телефоном. Проверьте совпадения перед сохранением.',code:'possible_duplicate',matches});}
          const newExtra={...(c.patientExtra||{}),...(data.extra||{})};for(const k of ['age','plan','note'])if(Object.hasOwn(data.extra||{},k))newExtra[k]=newExtra[k].trim();
          const coreVis={...(c.patientVisibility||{})},extraVis={...(c.patientExtraVisibility||{})};for(const [key,value] of Object.entries(data.visibility||{}))(telegramPatient.core.includes(key)?coreVis:extraVis)[key]=value;
          const extraChanged=!isDeepStrictEqual(newExtra,c.patientExtra||{}),visibilityChanged=!isDeepStrictEqual(coreVis,c.patientVisibility||{})||!isDeepStrictEqual(extraVis,c.patientExtraVisibility||{});
          c.patient=next;if(data.extra!==undefined)c.patientExtra=newExtra;c.patientSources||={};changed.forEach(k=>{c.patientSources[k]={source:'staff',at:new Date().toISOString()};});if(data.visibility!==undefined){c.patientVisibility=coreVis;c.patientExtraVisibility=extraVis;}
          if(data.assigneeUserId!==undefined&&data.assigneeUserId!==(c.assigneeUserId||'')){c.assigneeUserId=data.assigneeUserId;identity.audit(state,u,'conversation_assigned','conversation',id);}
          if(changed.length||extraChanged||visibilityChanged){c.patientVersion=version+1;identity.audit(state,u,'telegram_patient_updated','conversation',id);}if(data.personalVisibility!==undefined){personalCardVisibility.apply(u,conversationRef.reference(c),data.personalVisibility);identity.audit(state,u,'preferences_updated','staff',u.id);}return response(200,{...telegramPatient.view(c,u),patientSources:c.patientSources,patientVersion:Number.isSafeInteger(c.patientVersion)?c.patientVersion:0,assigneeUserId:c.assigneeUserId||'',...(data.personalVisibility!==undefined?{user:identity.publicUser(u),personalVisibilityApplied:true}:{})});});return json(res,result.status,result.data);
      }
      if(req.method==='POST'&&action==='send'){
        const b=await body(req),text=typeof b.text==='string'?b.text.trim():'',key=String(b.requestId||'');if(!text||text.length>4096||!/^[a-zA-Z0-9_-]{16,100}$/.test(key))return fail(res,400,'Проверьте текст сообщения и идентификатор запроса.');
        if(testOrganizations){
          // Test-only path: resolve the clinic from the session, then validate
          // the same bot revision under lock before reserving the send.
          let orgId,creds,start;
          try{orgId=await testOrganizations.organizationForToken(token);creds=await testBots.credentials(orgId);if(!creds)return fail(res,503,'Бот клиники не подключён.');
            start=await testOrganizations.transactByTokenWithBot(token,creds,(state,u)=>{
              const c=state.conversations[id];if(!c)return error(404,'Чат не найден');if(state.sends[key])return error(409,'Этот запрос уже обрабатывался. Проверьте историю перед повторной отправкой.');if(state.jobs.some(j=>j.chatId===id&&j.stage==='sending'))return error(409,'ИИ уже отправляет ответ.');
              delete c.intake;delete c.awaitingContactReply;delete c.waitingPaused;c.modeVersion=(c.modeVersion||0)+1;state.jobs.filter(j=>j.chatId===id&&j.stage==='queued').forEach(j=>j.stage='done');c.mode='assigned';if(!c.handoff)c.handoff={reason:'Сотрудник отвечает вручную',summary:shortContext(c),at:new Date().toISOString()};
              state.sends[key]={chatId:id,status:'pending',at:new Date().toISOString(),actorId:u.id,actorName:u.name,botRevision:creds.revision,botRoute:creds.route,kind:'experimental_manual'};identity.audit(state,u,'telegram_send_requested','conversation',id);return response(200,{ok:true});
            });
          }catch(e){if(e.message==='unauthorized')return fail(res,401,'Сессия закончилась. Войдите снова.');if(e.message==='bot_changed')return fail(res,409,'Бот изменился. Повторите отправку.');throw e;}
          if(start.value.status!==200)return json(res,start.value.status,start.value.data);
          // Bot transport is confined to the unshipped, explicitly injected tenant experiment.
          const {createTelegram}=require('./integrations/telegram');let sent;try{sent=await observability.measureProviderRequest('telegram',()=>createTelegram(external,creds.token).send(id,text));}catch(_){sent=null;}
          // Finish by the server-resolved organization, not a client parameter;
          // preserve the outcome even if the employee logged out during sending.
          const finish=await testOrganizations.transact(start.organizationId,state=>{const c=state.conversations[id],entry=state.sends[key];if(!c||!entry||entry.status!=='pending'||entry.botRevision!==creds.revision||entry.botRoute!==creds.route)return error(502,'Результат отправки неизвестен. Проверьте Telegram перед повтором.');
            if(!sent){entry.status='unknown';return error(502,'Результат отправки неизвестен. Проверьте Telegram перед повтором.');}if(!sent.ok){entry.status='failed';return error(502,'Telegram не подтвердил отправку.');}
            entry.status='sent';c.messages.push({id:String(sent.result?.message_id||key),direction:'out',author:'admin',staffId:entry.actorId,staffName:entry.actorName,text,at:new Date().toISOString()});return response(200,{ok:true});});return json(res,finish.status,finish.data);
        }
        const start=await tx(state=>{
          const c=state.conversations[id];if(!c)return error(404,'Чат не найден');const channel=c.channel||'telegram';
          if(!channelConfigured(channel))return error(503,channelName(channel)+' не настроен для отправки.');
          if(state.sends[key])return error(409,'Этот запрос уже обрабатывался. Проверьте историю перед повторной отправкой.');
          if(state.jobs.some(j=>j.chatId===id&&j.stage==='sending'))return error(409,'ИИ уже отправляет ответ. Дождитесь результата и обновите чат.');
          delete c.intake;delete c.awaitingContactReply;delete c.waitingPaused;c.modeVersion=(c.modeVersion||0)+1;state.jobs.filter(j=>j.chatId===id&&j.stage==='queued').forEach(j=>j.stage='done');c.mode='assigned';if(!c.handoff)c.handoff={reason:'Сотрудник отвечает вручную',summary:shortContext(c),at:new Date().toISOString()};
          const context={channel,channelAddress:c.channelAddress||c.id,providerConversationId:c.providerConversationId,emailSubject:c.emailSubject,replyToMessageId:c.replyToMessageId,emailReferences:c.emailReferences};
          state.sends[key]={chatId:id,channel,status:'pending',at:new Date().toISOString(),actorId:actor.id,actorName:actor.name};identity.audit(state,actor,channel==='telegram'?'telegram_send_requested':'channel_send_requested','conversation',id);return response(200,{ok:true,...context});
        });
        if(start.status!==200)return json(res,start.status,start.data);
        const context=start.data;let sent;try{sent=await observability.measureProviderRequest(context.channel,()=>sendChannel(context.channel,context,text));}catch(_){sent=null;}
        const finish=await store.transact(state=>{
          const c=state.conversations[id],entry=state.sends[key];if(!c||!entry)return error(502,'Результат отправки неизвестен. Проверьте канал перед повтором.');
          if(!sent){entry.status='unknown';return error(502,'Результат отправки неизвестен. Проверьте канал перед повтором.');}
          if(!sent.ok){entry.status='failed';return error(502,channelName(context.channel)+' не подтвердил отправку.');}
          entry.status='sent';updateEmailReply(state,c,sent);c.messages.push({id:providerMessageId(sent,key),direction:'out',author:'admin',staffId:entry.actorId,staffName:entry.actorName,text,at:new Date().toISOString(),channel:context.channel});return response(200,{ok:true});
        });return json(res,finish.status,finish.data);
      }
      return fail(res,405,'Метод не поддерживается');
    }catch(e){if(e.httpStatus)return fail(res,e.httpStatus,e.message);if(e.message==='too_large')return fail(res,413,'Слишком большой запрос');if(e.message==='bad_json')return fail(res,400,'Некорректный JSON');observability.log('error','http_request_failed',{error_type:observability.classifyError(e)});return fail(res,502,'Ошибка сервиса или хранилища. Проверьте настройки и журналы Render.');}
  }));
  server.ready=integrationInitPromise.then(async()=>{
    if(tenantBotRegistry)await tenantBotRegistry.ready();
    if(closed)return;
    if(tenantAiScheduler)tenantAiScheduler.start();
    if(config.staffAccessMode!=='restricted')return;
    if(typeof store.inspect!=='function')throw Error('restricted_staff_mode_read_only_preflight_unavailable');
    const report=await store.inspect(state=>restrictedRoles.readiness(state,aiSettings.current(state).config));
    if(!restrictedRoles.readyToEnable(report))throw Error('restricted_staff_mode_preflight_failed');
  });server.observability=observability;Object.defineProperty(server,'telegramReady',{get:()=>telegramBootPromise});server.once('close',()=>{closed=true;workerTimers.forEach(timer=>clearInterval(timer));const tenantAiStopped=tenantAiScheduler?tenantAiScheduler.stop().catch(()=>{}):Promise.resolve(),legacyAiStopped=aiWorkerPool?aiWorkerPool.stop().catch(()=>{}):Promise.resolve();mailru.close();telegramUser.close().catch(()=>{}).finally(()=>{Promise.all([tenantAiStopped,legacyAiStopped]).finally(()=>store.close().catch(()=>{}));});});return server;
}
module.exports={createServer};
