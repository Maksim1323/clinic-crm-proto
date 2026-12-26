'use strict';
// Explicitly invoked, synthetic-data checks. The Telegram check only opens an MTProto session; it sends no messages.
const {readConfig}=require('../config');
const {createExternalClient}=require('../integrations/http-client');
const {createAI}=require('../integrations/ai');
const {createGigachatFetch}=require('../integrations/gigachat-transport');
const {createTelegramUser}=require('../integrations/telegram-user');
async function runAi(env,fetchImpl=global.fetch){const config=readConfig(env);const transport=config.aiProvider==='gigachat'?createGigachatFetch(fetchImpl):fetchImpl;const ai=createAI(config,createExternalClient(transport),transport);if(ai.configError)throw Error('configuration');const output=await ai.staffAssist('summary',JSON.stringify([{role:'patient',text:'Синтетический тест: пожалуйста, перезвоните.'}]));if(!output.summary)throw Error('response');return {status:'ok',integration:'ai',provider:config.aiProvider};}
async function runTelegram(env,fetchImpl=global.fetch,dependencies={}){void fetchImpl;const config=readConfig(env),account=createTelegramUser(config,dependencies.telegramUserDependencies||{});if(!account.configured)throw Error('configuration');try{await account.start({loadState:async()=>({}),onMessage:async()=>{}});if(!account.isReady())throw Error('response');return {status:'ok',integration:'telegram',transport:'user-account'};}catch(_){throw Error('response');}finally{await account.close();}}
module.exports={runAi,runTelegram};
