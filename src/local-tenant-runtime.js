'use strict';
// LOCAL SYNTHETIC DATA ONLY: never used by the ordinary server. The underlying
// stores independently reject non-local databases and non-crm_org_test names.
const {openExperimentalStore}=require('./storage/experimental-organization-store');
const {openExperimentalBots}=require('./storage/experimental-bot-registry');
const {openExperimentalTenantAiSimulation}=require('./workflow/experimental-tenant-ai-simulation');
const {openExperimentalTenantAiScheduler}=require('./workflow/experimental-tenant-ai-scheduler');
const {openExperimentalWebhookSimulation}=require('./integrations/experimental-webhook-simulation');
const {createServer}=require('./app');
// Accept only this synthetic format. No actual token may be entered: a real
// token can theoretically match the syntax, and this check cannot prove origin.
const TEST_TOKEN=/^(900\d{3}):test_[a-z0-9]{30}$/;
const KEY=Buffer.alloc(32,0x73); // deliberately non-secret: synthetic data only
function createLocalTenantRuntime({databaseUrl,env=process.env,intervalMs=100}={}){
 if(env.RENDER||env.CRM_LOCAL_SYNTHETIC_ONLY!=='yes'||env.TELEGRAM_BOT_TOKEN||env.TELEGRAM_WEBHOOK_SECRET||env.TELEGRAM_API_ID||env.TELEGRAM_API_HASH||env.TELEGRAM_SESSION||env.GEMINI_API_KEY||env.GIGACHAT_AUTH_KEY||env.OPENAI_API_KEY)throw Error('synthetic_runtime_only');
 const store=openExperimentalStore(databaseUrl);
 let bots,app,scheduler,listening=false,stopped=false,starting=false,messageId=10000;
 const fakeFetch=async url=>{
  if(typeof url!=='string'||!/^https:\/\/api\.telegram\.org\/bot900\d{3}:test_[a-z0-9]{30}\/sendMessage$/.test(url))throw Error('synthetic_network_blocked');
  return {ok:true,json:async()=>({ok:true,result:{message_id:++messageId}})};
 };
 async function start(port=0){
  if(stopped||listening||starting||!Number.isSafeInteger(port)||port<0||port>65535)throw Error('invalid_runtime_state');starting=true;
  // Initialization is sequential to avoid two concurrent CREATE SCHEMA calls
  // on a completely empty local test database.
  await store.ready;
  bots=openExperimentalBots({databaseUrl,key:KEY,verify:async token=>{const m=TEST_TOKEN.exec(token);if(!m)throw Error('synthetic_bot_only');return {id:Number(m[1]),is_bot:true};}});await bots.ready;
  const worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async()=>({action:'reply',reply:'Здравствуйте! Чем могу помочь?'}),simulateTelegram:async({token})=>{if(!TEST_TOKEN.test(token))throw Error('synthetic_bot_only');return {status:'sent',messageId:++messageId};}});
  scheduler=openExperimentalTenantAiScheduler({store,worker,intervalMs});
  const scoped={ready:Promise.resolve(),kind:'experimental-postgres',transact:async()=>{throw Error('unscoped_store_forbidden');},close:async()=>{}};
  const webhook=openExperimentalWebhookSimulation({bots,simulateSetWebhook:async({token})=>{if(!TEST_TOKEN.test(token))throw Error('synthetic_bot_only');return {ok:true};}});
  app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,testSimulatedWebhook:webhook,env:{AI_AUTO_REPLY:'true'},fetch:fakeFetch});
  await app.ready;await new Promise((resolve,reject)=>{app.once('error',reject);app.listen(port,'127.0.0.1',()=>{app.off('error',reject);resolve();});});listening=true;scheduler.start();return app.address();
 }
 async function close(){
  if(stopped)return;stopped=true;if(scheduler)await scheduler.stop();
  if(listening)await new Promise((resolve,reject)=>app.close(err=>err?reject(err):resolve()));
  await Promise.all([...(bots?[bots.close()]:[]),store.close()]);
 }
 return {start,close};
}
module.exports={createLocalTenantRuntime};
