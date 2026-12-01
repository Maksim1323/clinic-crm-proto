'use strict';
// LOCAL TEST ONLY. Never imported by the regular server. The injected function
// is a simulator; this module does not itself issue any network requests.
function openExperimentalWebhookSimulation({bots,simulateSetWebhook}){
 if(!bots||typeof bots.beginWebhookForToken!=='function'||typeof bots.finishWebhook!=='function'||typeof simulateSetWebhook!=='function')throw Error('invalid_test_configuration');
 async function activate(sessionToken,baseUrl,confirmed){
  const attempt=await bots.beginWebhookForToken(sessionToken,baseUrl,confirmed);
  if(attempt.status==='already_confirmed')return {status:'already_confirmed'};
  let status='unknown';
  try{
   // A malformed, rejected or interrupted result is treated conservatively:
   // the external service may have accepted the request despite the response.
   const result=await simulateSetWebhook({token:attempt.token,url:attempt.target,secret:attempt.secret,dropPendingUpdates:false});
   if(result?.ok===true)status='confirmed';
  }catch(_){/* uncertain outcome, never retry automatically */}
  const saved=await bots.finishWebhook(attempt,status);
  return {status:saved?status:'unresolved'};
 }
 return {activate};
}
module.exports={openExperimentalWebhookSimulation};
