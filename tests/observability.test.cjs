'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createObservability,classifyRequestRoute}=require('../apps/api/src/observability/monitor');
const {createServer}=require('../apps/api/src/app');

const METRICS_TOKEN='synthetic_metrics_token_that_is_long_enough_123456';
const CORRELATION_ID='00000000-0000-4000-8000-000000000123';

function makeServer(t,{env={},tenantStore}={}){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'crm-observability-'));
 const logLines=[];
 const server=createServer({env,dataFile:path.join(directory,'state.json'),tenantStore,observabilityLogger:line=>logLines.push(line)});
 t.after(async()=>{
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  else await new Promise(resolve=>setImmediate(resolve));
  fs.rmSync(directory,{recursive:true,force:true});
 });
 return {server,logLines};
}
async function listen(server){await server.ready;await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});return `http://127.0.0.1:${server.address().port}`;}

 test('bounded structured metrics simulate alerts and keep PII/secrets out of logs',async()=>{
 const logs=[],monitor=createObservability({env:{CRM_METRICS_TOKEN:METRICS_TOKEN,CRM_ALERT_API_P95_MS:'20',CRM_ALERT_API_ERRORS_5M:'2',CRM_ALERT_AI_P95_MS:'10',CRM_ALERT_PROVIDER_ERRORS_5M:'2',CRM_ALERT_QUEUE_AGE_MS:'15',CRM_ALERT_DB_LOCK_WAIT_MS:'5'},writeLog:line=>logs.push(line)});
 assert.equal(monitor.metricsEnabled,true);assert.equal(monitor.verifyMetricsToken(METRICS_TOKEN),true);assert.equal(monitor.verifyMetricsToken('wrong'),false);
 await monitor.runWithCorrelationId(CORRELATION_ID,async()=>{
  monitor.log('info','safe_log_probe',{method:'POST',route:'api',status:200,duration_ms:1,patient_name:'Synthetic Patient Name 8192',message:'Synthetic private note 4071',token:'synthetic_secret_7742',authorization:'Bearer synthetic_bearer_9381'});
  monitor.recordApiRequest({method:'POST',route:'api',status:200,durationMs:25});
  monitor.recordApiRequest({method:'GET',route:'api',status:500,durationMs:5});
  monitor.recordApiRequest({method:'POST',route:'api',status:503,durationMs:50});
  monitor.recordProviderRequest('gemini',40);
  monitor.recordProviderRequest('telegram',12,Object.assign(new Error('synthetic provider message must not be logged'),{status:503}));
  monitor.recordProviderRequest('telegram',14,Object.assign(new Error('synthetic bearer must not be logged'),{status:429}));
  await monitor.measureProviderRequest('whatsapp',async()=>({ok:false}));
  await monitor.measureProviderRequest('gemini',async()=>({ok:false}));
  await assert.rejects(monitor.measureProviderRequest('openai',async()=>{throw Object.assign(new Error('synthetic provider exception must not be logged'),{status:503});}),/synthetic provider exception/);
  monitor.recordQueueAge('legacy',21);
  monitor.recordDbLockWait('legacy',6);
 });
 const rows=logs.map(line=>JSON.parse(line));
 assert(rows.length>8);assert(rows.every(row=>row.timestamp&&row.level&&row.event));
 assert(rows.every(row=>row.correlation_id===CORRELATION_ID),'request-scope structured logs carry a correlation ID');
 const serialized=logs.join('\n');
 for(const forbidden of ['Synthetic Patient Name','Synthetic private note','synthetic_secret_7742','synthetic_bearer_9381','synthetic provider message','synthetic bearer','synthetic provider exception'])assert(!serialized.includes(forbidden),`log leak: ${forbidden}`);
 const firing=rows.filter(row=>row.event==='alert_state_changed'&&row.alert_state==='firing').map(row=>row.alert);
 for(const alert of ['api_latency_p95','api_errors_5m','ai_latency_p95','provider_errors_5m','queue_age','db_lock_wait_p95'])assert(firing.includes(alert),`expected simulated alert: ${alert}`);
 const prometheus=monitor.exportPrometheus();
 assert.match(prometheus,/clinic_crm_http_request_duration_ms\{method="POST",route="api",quantile="0\.95"\} 50/);
 assert.match(prometheus,/clinic_crm_http_request_duration_ms\{method="POST",route="api",quantile="0\.99"\} 50/);
 assert.match(prometheus,/clinic_crm_http_request_duration_ms\{method="ALL",route="customer",quantile="0\.95"\} 50/);
 assert.match(prometheus,/clinic_crm_ai_provider_request_duration_ms\{provider="gemini",quantile="0\.95"\} 40/);
 assert.match(prometheus,/clinic_crm_provider_request_duration_ms\{provider="telegram",quantile="0\.95"\} 14/);
 assert.match(prometheus,/clinic_crm_provider_errors_total\{provider="telegram",error_class="upstream_5xx"\} 1/);
 assert.match(prometheus,/clinic_crm_provider_errors_total\{provider="whatsapp",error_class="upstream_5xx"\} 1/);
 assert.match(prometheus,/clinic_crm_ai_queue_age_ms\{worker="legacy",quantile="0\.95"\} 21/);
 assert.match(prometheus,/clinic_crm_db_lock_wait_ms\{storage="legacy",quantile="0\.95"\} 6/);
 for(const alert of ['api_latency_p95','api_errors_5m','ai_latency_p95','provider_errors_5m','queue_age','db_lock_wait_p95'])assert.match(prometheus,new RegExp(`clinic_crm_alert_active\\{alert="${alert}"\\} 1`));
 assert(!prometheus.includes('Synthetic Patient Name'));assert.equal(classifyRequestRoute('/api/whatsapp/webhook/synthetic-secret-path'),'webhook');
 assert.equal(classifyRequestRoute('/api/auth/login'),'auth');assert.equal(classifyRequestRoute('/metrics'),'metrics');
 assert.throws(()=>createObservability({env:{CRM_METRICS_TOKEN:'too-short'}}),/observability_metrics_token_too_short/);
});

test('latency samples are bounded while totals remain monotonic',()=>{
 const monitor=createObservability({env:{},writeLog:()=>{}});
 for(let i=0;i<1100;i++)monitor.recordApiRequest({method:'GET',route:'api',status:200,durationMs:i});
 const api=monitor.snapshot().api.latency.find(item=>item.methodRoute==='GET|api');
 assert.equal(api.observations,1100);assert.equal(api.windowSize,1024);assert.equal(api.p99Ms,1089);
 assert.equal(monitor.metricsEnabled,false);
});

test('HTTP request IDs, liveness/readiness and authenticated metrics are exposed safely',async t=>{
 const {server,logLines}=makeServer(t,{env:{CRM_METRICS_TOKEN:METRICS_TOKEN}}),root=await listen(server);
 const live=await fetch(root+'/live');assert.equal(live.status,200);assert.deepEqual(await live.json(),{status:'ok'});
 const ready=await fetch(root+'/ready');assert.equal(ready.status,200);assert.equal((await ready.json()).status,'ok');
 const health=await fetch(root+'/health');assert.equal(health.status,200);assert.equal((await health.json()).storage,'temporary');
 const request=await fetch(root+'/api/manual',{headers:{'x-request-id':CORRELATION_ID}});assert.equal(request.status,401);assert.equal(request.headers.get('x-request-id'),CORRELATION_ID);
 const rejected=await fetch(root+'/metrics');assert.equal(rejected.status,401);assert.equal(rejected.headers.get('www-authenticate'),'Bearer');
 const wrong=await fetch(root+'/metrics',{headers:{authorization:'Bearer '+METRICS_TOKEN.slice(0,-1)+'x'}});assert.equal(wrong.status,401);
 const metrics=await fetch(root+'/metrics',{headers:{authorization:'Bearer '+METRICS_TOKEN}});assert.equal(metrics.status,200);assert.match(metrics.headers.get('content-type'),/text\/plain/);
 const body=await metrics.text();assert.match(body,/clinic_crm_http_requests_total/);assert.match(body,/clinic_crm_http_request_duration_ms/);
 const requestLogs=logLines.map(line=>JSON.parse(line)).filter(row=>row.event==='http_request_complete');
 assert(requestLogs.some(row=>row.correlation_id===CORRELATION_ID&&row.route==='api'&&row.status===401));
 assert(requestLogs.every(row=>!Object.hasOwn(row,'path')&&!Object.hasOwn(row,'query')&&!Object.hasOwn(row,'authorization')));
});

test('readiness fails closed without leaking storage exception details while liveness stays available',async t=>{
 const tenantStore={ready:Promise.resolve(),kind:'synthetic-tenant',async check(){throw Object.assign(new Error('synthetic database url and patient data'),{code:'ECONNREFUSED'});},async close(){},async transact(){throw Error('unscoped_tenant_transaction_forbidden');},async login(){return {status:401};},async register(){return {status:400};},async transactByToken(){throw Error('unauthorized');}};
 const {server,logLines}=makeServer(t,{tenantStore}),root=await listen(server);
 const live=await fetch(root+'/live');assert.equal(live.status,200);
 const ready=await fetch(root+'/ready');assert.equal(ready.status,503);assert.deepEqual(await ready.json(),{status:'not_ready'});
 const health=await fetch(root+'/health');assert.equal(health.status,503);assert.deepEqual(await health.json(),{status:'not_ready'});
 const serialized=logLines.join('\n');assert(!serialized.includes('synthetic database url'));assert(!serialized.includes('patient data'));
 assert(logLines.map(line=>JSON.parse(line)).some(row=>row.event==='readiness_check_failed'&&row.error_type==='network'));
});

test('metrics endpoint stays hidden unless a sufficiently long bearer token is configured',async t=>{
 const {server}=makeServer(t),root=await listen(server);
 const response=await fetch(root+'/metrics');assert.equal(response.status,404);
});
