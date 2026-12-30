'use strict';

const {AsyncLocalStorage}=require('node:async_hooks');
const crypto=require('node:crypto');

const WINDOW_SIZE=1024;
const ERROR_WINDOW_MS=5*60_000;
const MAX_ERROR_EVENTS=10_000;
const AI_PROVIDERS=new Set(['gemini','gigachat','openai']);
const PROVIDERS=new Set([...AI_PROVIDERS,'telegram','telegram_bot_api','vk','whatsapp','gmail','mailru','unknown']);
const STORAGE_KINDS=new Set(['legacy','tenant','unknown']);
const WORKER_KINDS=new Set(['legacy','tenant','unknown']);
const METHODS=new Set(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']);
const ROUTES=new Set(['health','readiness','metrics','auth','webhook','api','static','other']);
const ERROR_CLASSES=new Set(['timeout','request_rejected','upstream_4xx','upstream_5xx','network','invalid_response','type_error','internal_error','other']);
const ALERT_NAMES=new Set(['api_latency_p95','api_errors_5m','ai_latency_p95','provider_errors_5m','queue_age','db_lock_wait_p95']);
const DEFAULT_THRESHOLDS=Object.freeze({apiP95Ms:2_000,apiErrors5m:5,aiP95Ms:30_000,providerErrors5m:5,queueAgeMs:30_000,dbLockWaitMs:1_000});

function percentile(values,quantile){
 if(!values.length)return null;
 const ordered=values.slice().sort((a,b)=>a-b),index=Math.min(ordered.length-1,Math.max(0,Math.ceil(ordered.length*quantile)-1));
 return Number(ordered[index].toFixed(2));
}
function positiveSetting(value,fallback,max=3_600_000){
 if(!/^[1-9][0-9]*$/.test(String(value||'')))return fallback;
 const number=Number(value);return Number.isSafeInteger(number)&&number<=max?number:fallback;
}
function normalizedProvider(value){return PROVIDERS.has(value)?value:'unknown';}
function normalizedStorage(value){return STORAGE_KINDS.has(value)?value:'unknown';}
function normalizedWorker(value){return WORKER_KINDS.has(value)?value:'unknown';}
function normalizedMethod(value){const method=String(value||'').toUpperCase();return METHODS.has(method)?method:'OTHER';}
function normalizedRoute(value){return ROUTES.has(value)?value:'other';}
function classifyProviderError(error){
 if(error?.name==='TimeoutError'||error?.name==='AbortError')return 'timeout';
 if(Number.isInteger(error?.status)&&error.status>=500&&error.status<=599)return 'upstream_5xx';
 if(Number.isInteger(error?.status)&&error.status>=400&&error.status<=499)return 'upstream_4xx';
 if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(error?.code))return 'network';
 if(error?.message==='invalid_response'||error instanceof SyntaxError)return 'invalid_response';
 return 'other';
}
function classifyError(error){
 if(error?.name==='TimeoutError'||error?.name==='AbortError')return 'timeout';
 if(error instanceof SyntaxError)return 'invalid_response';
 if(Number.isInteger(error?.httpStatus))return 'request_rejected';
 if(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(error?.code))return 'network';
 if(error?.name==='TypeError')return 'type_error';
 return 'internal_error';
}
function createObservability({env=process.env,writeLog}={}){
 if(writeLog===undefined)writeLog=env.NODE_ENV==='test'||process.env.NODE_ENV==='test'?()=>{}:line=>console.log(line);
 if(typeof writeLog!=='function')throw Error('invalid_observability_logger');
 const token=String(env.CRM_METRICS_TOKEN||'').trim();
 if(token&&Buffer.byteLength(token)<32)throw Error('observability_metrics_token_too_short');
 const thresholds={
  apiP95Ms:positiveSetting(env.CRM_ALERT_API_P95_MS,DEFAULT_THRESHOLDS.apiP95Ms),
  apiErrors5m:positiveSetting(env.CRM_ALERT_API_ERRORS_5M,DEFAULT_THRESHOLDS.apiErrors5m,MAX_ERROR_EVENTS),
  aiP95Ms:positiveSetting(env.CRM_ALERT_AI_P95_MS,DEFAULT_THRESHOLDS.aiP95Ms),
  providerErrors5m:positiveSetting(env.CRM_ALERT_PROVIDER_ERRORS_5M,DEFAULT_THRESHOLDS.providerErrors5m,MAX_ERROR_EVENTS),
  queueAgeMs:positiveSetting(env.CRM_ALERT_QUEUE_AGE_MS,DEFAULT_THRESHOLDS.queueAgeMs),
  dbLockWaitMs:positiveSetting(env.CRM_ALERT_DB_LOCK_WAIT_MS,DEFAULT_THRESHOLDS.dbLockWaitMs)
 };
 const context=new AsyncLocalStorage(),apiSeries=new Map(),apiAll={values:[],count:0,sum:0,last:null},aiSeries=new Map(),providerSeries=new Map(),queueSeries=new Map(),dbSeries=new Map();
 const requestCounts=new Map(),providerErrorCounts=new Map(),providerErrorWindows=new Map(),apiErrorWindow=[];
 const workerActive={legacy:0,tenant:0,unknown:0},alerts=new Map();
 const acceptedLogFields=new Set(['method','route','status','duration_ms','error_type','provider','storage','worker','active','queue_age_ms','alert','alert_state','value','threshold','port']);
 function safeNumber(value){return typeof value==='number'&&Number.isFinite(value)&&value>=0?Number(value.toFixed(2)):null;}
 function push(series,value){series.values.push(value);if(series.values.length>WINDOW_SIZE)series.values.shift();series.count++;series.sum+=value;series.last=value;}
 function seriesFor(map,key){let series=map.get(key);if(!series){series={values:[],count:0,sum:0,last:null};map.set(key,series);}return series;}
 function log(level,event,fields={}){
  const safeLevel=['debug','info','warn','error'].includes(level)?level:'info';
  const safeEvent=typeof event==='string'&&/^[a-z][a-z0-9_]{1,63}$/.test(event)?event:'internal_event';
  const row={timestamp:new Date().toISOString(),level:safeLevel,event:safeEvent};
  row.correlation_id=context.getStore()?.correlationId||crypto.randomUUID();
  for(const [key,value] of Object.entries(fields||{})){
   if(!acceptedLogFields.has(key))continue;
   if(key==='method'){const method=normalizedMethod(value);if(method!=='OTHER'||value==='OTHER')row[key]=method;}
   else if(key==='route'){const route=normalizedRoute(value);if(route!=='other'||value==='other')row[key]=route;}
   else if(key==='provider'){if(PROVIDERS.has(value))row[key]=value;}
   else if(key==='storage'){if(STORAGE_KINDS.has(value))row[key]=value;}
   else if(key==='worker'){if(WORKER_KINDS.has(value))row[key]=value;}
   else if(key==='error_type'){if(ERROR_CLASSES.has(value))row[key]=value;}
   else if(key==='alert'){if(ALERT_NAMES.has(value))row[key]=value;}
   else if(key==='alert_state'){if(value==='firing'||value==='cleared')row[key]=value;}
   else if(key==='status'){if(Number.isInteger(value)&&value>=100&&value<=599)row[key]=value;}
   else if(key==='active'){if(Number.isSafeInteger(value)&&value>=0)row[key]=value;}
   else if(key==='port'){if(Number.isSafeInteger(value)&&value>=1&&value<=65535)row[key]=value;}
   else {const number=safeNumber(value);if(number!==null)row[key]=number;}
  }
  try{writeLog(JSON.stringify(row));}catch(_){}
 }
 function updateAlert(name,isFiring,value,threshold){
  if(!ALERT_NAMES.has(name))return;
  const previous=alerts.get(name)===true;
  alerts.set(name,isFiring===true);
  if(previous===(isFiring===true))return;
  log(isFiring?'warn':'info','alert_state_changed',{alert:name,alert_state:isFiring?'firing':'cleared',value,threshold});
 }
 function prune(times,now){while(times.length&&now-times[0]>ERROR_WINDOW_MS)times.shift();}
 function refreshErrorAlerts(now=Date.now()){
  prune(apiErrorWindow,now);updateAlert('api_errors_5m',apiErrorWindow.length>=thresholds.apiErrors5m,apiErrorWindow.length,thresholds.apiErrors5m);
  for(const window of providerErrorWindows.values())prune(window,now);
  const providerErrors=[...providerErrorWindows.values()].reduce((sum,window)=>sum+window.length,0);
  updateAlert('provider_errors_5m',providerErrors>=thresholds.providerErrors5m,providerErrors,thresholds.providerErrors5m);
 }
 function recordApiRequest({method,route,status,durationMs}){
  const safeMethod=normalizedMethod(method),safeRoute=normalizedRoute(route),safeStatus=Number.isInteger(status)&&status>=100&&status<=599?status:500;
  const duration=safeNumber(durationMs);if(duration===null)return;
  const key=`${safeMethod}|${safeRoute}`,series=seriesFor(apiSeries,key);push(series,duration);
  const statusClass=`${Math.floor(safeStatus/100)}xx`,countKey=`${safeMethod}|${safeRoute}|${statusClass}`;requestCounts.set(countKey,(requestCounts.get(countKey)||0)+1);
  if(!['health','readiness','metrics','static'].includes(safeRoute))push(apiAll,duration);
  if(safeStatus>=500){const now=Date.now();apiErrorWindow.push(now);if(apiErrorWindow.length>MAX_ERROR_EVENTS)apiErrorWindow.shift();prune(apiErrorWindow,now);}
  log(safeStatus>=500?'error':'info','http_request_complete',{method:safeMethod,route:safeRoute,status:safeStatus,duration_ms:duration});
  if(apiAll.count<10||apiAll.count%16===0||duration>thresholds.apiP95Ms){const p95=percentile(apiAll.values,.95);updateAlert('api_latency_p95',p95!==null&&p95>thresholds.apiP95Ms,p95,thresholds.apiP95Ms);}
  refreshErrorAlerts();
 }
 function recordProviderRequest(provider,durationMs,error=null){
  const safeProviderName=normalizedProvider(provider),duration=safeNumber(durationMs);if(duration===null)return;
  const providerLatency=seriesFor(providerSeries,safeProviderName);push(providerLatency,duration);
  if(AI_PROVIDERS.has(safeProviderName)){
   const aiLatency=seriesFor(aiSeries,safeProviderName);push(aiLatency,duration);
   const providerP95s=[...aiSeries.values()].map(item=>percentile(item.values,.95)).filter(value=>value!==null),worstProviderP95=Math.max(...providerP95s);
   updateAlert('ai_latency_p95',worstProviderP95>thresholds.aiP95Ms,worstProviderP95,thresholds.aiP95Ms);
  }
  if(error){
   const errorClass=classifyProviderError(error),key=`${safeProviderName}|${errorClass}`;providerErrorCounts.set(key,(providerErrorCounts.get(key)||0)+1);
   const now=Date.now(),window=providerErrorWindows.get(safeProviderName)||[];window.push(now);if(window.length>MAX_ERROR_EVENTS)window.shift();prune(window,now);providerErrorWindows.set(safeProviderName,window);
  } else {const window=providerErrorWindows.get(safeProviderName)||[];prune(window,Date.now());providerErrorWindows.set(safeProviderName,window);}
  refreshErrorAlerts();
  log(error?'warn':'info','provider_request_complete',{provider:safeProviderName,duration_ms:duration,...(error?{error_type:classifyProviderError(error)}:{})});
 }
 async function measureProviderRequest(provider,operation){
  if(typeof operation!=='function')throw Error('invalid_observed_operation');
  if(!context.getStore())return runWithCorrelationId(undefined,()=>measureProviderRequest(provider,operation));
  const started=process.hrtime.bigint();let failure=null;
  try{const result=await operation();if(result&&result.ok===false)failure=Object.assign(new Error('provider_rejected'),{status:Number.isInteger(result.status)?result.status:502});return result;}
  catch(error){failure=error;throw error;}
  finally{recordProviderRequest(provider,Number(process.hrtime.bigint()-started)/1e6,failure);}
 }
 function recordQueueAge(worker,queueAgeMs){
  const kind=normalizedWorker(worker),age=safeNumber(queueAgeMs);if(age===null)return;
  const series=seriesFor(queueSeries,kind);push(series,age);const p95=percentile(series.values,.95);
  updateAlert('queue_age',p95!==null&&p95>thresholds.queueAgeMs,p95,thresholds.queueAgeMs);
  log('info','ai_queue_job_claimed',{worker:kind,queue_age_ms:age});
 }
 function setWorkerActive(worker,active){const kind=normalizedWorker(worker);if(Number.isSafeInteger(active)&&active>=0)workerActive[kind]=active;}
 function recordDbLockWait(storage,durationMs){
  const kind=normalizedStorage(storage),duration=safeNumber(durationMs);if(duration===null)return;
  const series=seriesFor(dbSeries,kind);push(series,duration);
  const p95=percentile(series.values,.95);if(series.count<10||series.count%16===0||duration>thresholds.dbLockWaitMs)updateAlert('db_lock_wait_p95',p95!==null&&p95>thresholds.dbLockWaitMs,p95,thresholds.dbLockWaitMs);
 }
 async function measureDbLockWait(storage,operation){
  if(typeof operation!=='function')throw Error('invalid_observed_operation');
  const started=process.hrtime.bigint();try{return await operation();}finally{recordDbLockWait(storage,Number(process.hrtime.bigint()-started)/1e6);}
 }
 function runWithCorrelationId(id,fn){
  if(typeof fn!=='function')throw Error('invalid_observability_context');
  const correlationId=typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)?id:crypto.randomUUID();
  return context.run({correlationId},fn);
 }
 function currentCorrelationId(){return context.getStore()?.correlationId||null;}
 function verifyMetricsToken(candidate){
  if(!token||typeof candidate!=='string')return false;
  const a=Buffer.from(candidate),b=Buffer.from(token);return a.length===b.length&&crypto.timingSafeEqual(a,b);
 }
 function formatLabels(labels){return Object.keys(labels).length?'{'+Object.entries(labels).map(([key,value])=>`${key}="${String(value).replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\n','\\n')}"`).join(',')+'}':'';}
 function appendSummary(lines,name,labels,series){
  if(!series)return;
  lines.push(`${name}${formatLabels({...labels,quantile:'0.95'})} ${percentile(series.values,.95)??0}`);
  lines.push(`${name}${formatLabels({...labels,quantile:'0.99'})} ${percentile(series.values,.99)??0}`);
  lines.push(`${name}_count${formatLabels(labels)} ${series.count}`);
  lines.push(`${name}_sum${formatLabels(labels)} ${Number(series.sum.toFixed(2))}`);
 }
 function exportPrometheus(){
  refreshErrorAlerts();
  const lines=['# HELP clinic_crm_http_requests_total Completed HTTP requests by bounded route group.','# TYPE clinic_crm_http_requests_total counter'];
  for(const [key,value] of requestCounts){const [method,route,statusClass]=key.split('|');lines.push(`clinic_crm_http_requests_total${formatLabels({method,route,status_class:statusClass})} ${value}`);}
  lines.push('# HELP clinic_crm_http_request_duration_ms Rolling API latency quantiles and lifetime count/sum.','# TYPE clinic_crm_http_request_duration_ms summary');
  for(const [key,series] of apiSeries){const [method,route]=key.split('|');if(method==='ALL')continue;appendSummary(lines,'clinic_crm_http_request_duration_ms',{method,route},series);}
  if(apiAll.count)appendSummary(lines,'clinic_crm_http_request_duration_ms',{method:'ALL',route:'customer'},apiAll);
  lines.push('# HELP clinic_crm_provider_request_duration_ms Outbound provider/channel request latency, including failed requests.','# TYPE clinic_crm_provider_request_duration_ms summary');
  for(const [provider,series] of providerSeries)appendSummary(lines,'clinic_crm_provider_request_duration_ms',{provider},series);
  lines.push('# HELP clinic_crm_ai_provider_request_duration_ms AI provider request latency, including failed requests.','# TYPE clinic_crm_ai_provider_request_duration_ms summary');
  for(const [provider,series] of aiSeries)appendSummary(lines,'clinic_crm_ai_provider_request_duration_ms',{provider},series);
  lines.push('# HELP clinic_crm_provider_errors_total Provider/channel request failures by bounded provider and safe error class.','# TYPE clinic_crm_provider_errors_total counter');
  for(const [key,value] of providerErrorCounts){const [provider,errorClass]=key.split('|');lines.push(`clinic_crm_provider_errors_total${formatLabels({provider,error_class:errorClass})} ${value}`);}
  lines.push('# HELP clinic_crm_ai_queue_age_ms Age of claimed AI queue jobs.','# TYPE clinic_crm_ai_queue_age_ms summary');
  for(const [worker,series] of queueSeries)appendSummary(lines,'clinic_crm_ai_queue_age_ms',{worker},series);
  lines.push("# HELP clinic_crm_db_lock_wait_ms Duration of the application's row-lock acquisition query.",'# TYPE clinic_crm_db_lock_wait_ms summary');
  for(const [storage,series] of dbSeries)appendSummary(lines,'clinic_crm_db_lock_wait_ms',{storage},series);
  lines.push('# HELP clinic_crm_ai_workers_active Active worker executions.','# TYPE clinic_crm_ai_workers_active gauge');
  for(const [worker,value] of Object.entries(workerActive))lines.push(`clinic_crm_ai_workers_active${formatLabels({worker})} ${value}`);
  lines.push('# HELP clinic_crm_alert_active Whether a local alert threshold is currently firing.','# TYPE clinic_crm_alert_active gauge');
  for(const alert of ALERT_NAMES)lines.push(`clinic_crm_alert_active${formatLabels({alert})} ${alerts.get(alert)===true?1:0}`);
  return lines.join('\n')+'\n';
 }
 function snapshot(){
  refreshErrorAlerts();
  const serialize=(map,labels)=>[...map.entries()].map(([key,series])=>({[labels]:key,observations:series.count,windowSize:series.values.length,lastMs:series.last,p95Ms:percentile(series.values,.95),p99Ms:percentile(series.values,.99)}));
  return {api:{requests:[...requestCounts.values()].reduce((a,b)=>a+b,0),latency:serialize(apiSeries,'methodRoute')},ai:{latency:serialize(aiSeries,'provider')},providers:{latency:serialize(providerSeries,'provider'),errors:[...providerErrorCounts.entries()].map(([key,count])=>({provider:key.split('|')[0],errorClass:key.split('|')[1],count}))},queueAge:serialize(queueSeries,'worker'),dbLockWait:serialize(dbSeries,'storage'),alerts:[...ALERT_NAMES].map(name=>({name,state:alerts.get(name)===true?'firing':'cleared'}))};
 }
 return {log,runWithCorrelationId,currentCorrelationId,recordApiRequest,recordProviderRequest,measureProviderRequest,recordQueueAge,setWorkerActive,recordDbLockWait,measureDbLockWait,verifyMetricsToken,exportPrometheus,snapshot,metricsEnabled:!!token,thresholds:Object.freeze({...thresholds}),classifyError};
}

function classifyRequestRoute(pathname){
 const path=typeof pathname==='string'?pathname:'';
 if(path==='/health'||path==='/live')return 'health';
 if(path==='/ready')return 'readiness';
 if(path==='/metrics')return 'metrics';
 if(path.startsWith('/api/auth/'))return 'auth';
 if(path.includes('webhook'))return 'webhook';
 if(path.startsWith('/api/'))return 'api';
 if(path==='/'||path==='/index.html'||path.startsWith('/css/')||path.startsWith('/js/')||path.startsWith('/images/'))return 'static';
 return 'other';
}

module.exports={createObservability,classifyRequestRoute,classifyProviderError,classifyError,DEFAULT_THRESHOLDS,WINDOW_SIZE};
