'use strict';
// Isolated test orchestration only. Never wired to server startup. All effects
// are injected simulations; real providers, Telegram and scheduling are absent.
const {openExperimentalTenantAiClaim}=require('./experimental-tenant-ai-claim');
const {riskyOutput}=require('./triage');
const {WAITING_FALLBACK}=require('./waiting');
function openExperimentalTenantAiSimulation({store,bots,simulateAI,simulateTelegram}){
 if(!store||!bots||typeof bots.credentials!=='function'||typeof simulateAI!=='function'||typeof simulateTelegram!=='function')throw Error('invalid_test_configuration');
 const queue=openExperimentalTenantAiClaim(store);
 async function runOnce(organizationId){
  const bot=await bots.credentials(organizationId);if(!bot)return {status:'no_bot'};
  let task;try{task=await queue.claim(organizationId,bot);}catch(e){if(e.message==='bot_changed')return {status:'stale'};throw e;}
  if(!task)return {status:'idle'};
  let decision,problem='';
  try{
   decision=task.kind==='notice'||task.kind==='intake'||task.kind==='waiting_reply'&&task.reply?{action:'reply',reply:task.reply}:await simulateAI(task.history,{clinic:task.clinic,waiting:task.mode==='waiting'});
  }catch(_){problem='provider_failure';}
  if(!problem&&(!decision||decision.action!=='reply'||typeof decision.reply!=='string'||!decision.reply.trim()||decision.reply.length>3500||riskyOutput(decision.reply)))problem='handoff';
  if(problem){
   if(task.mode==='waiting'&&task.kind!=='notice')decision={action:'reply',reply:WAITING_FALLBACK};
   else if(task.mode==='ai'){
    if(await queue.handoff(task,problem))return {status:'handoff'};
    await queue.stop(task,'stale');return {status:'stale'};
   }else{await queue.stop(task,'stale');return {status:'stale'};}
  }
  const reservation=await queue.reserve(task,decision.reply);
  if(!reservation){await queue.stop(task,'stale');return {status:'stale'};}
  // The injected sender must never be retried on an exception or malformed
  // response. The result may be unknown even when Telegram received a message.
  let result;
  try{result=await simulateTelegram({token:bot.token,chatId:reservation.chatId,text:reservation.text});}catch(_){result={status:'unknown'};}
  if(!result||!['sent','failed','unknown'].includes(result.status)||result.status==='sent'&&(!Number.isSafeInteger(result.messageId)||result.messageId<1))result={status:'unknown'};
  const finished=await queue.finish(reservation,result);
  return {status:finished?result.status:'unresolved'};
 }
 return {runOnce};
}
module.exports={openExperimentalTenantAiSimulation};
