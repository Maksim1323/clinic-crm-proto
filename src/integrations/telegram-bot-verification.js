'use strict';
// This helper is not wired to the experimental server or exposed over HTTP.
// Callers must enforce authorization, rate limits, secret handling and cutover.
const {createTelegram}=require('./telegram');
const TOKEN=/^([0-9]{5,15}):[A-Za-z0-9_-]{20,128}$/;
async function verifyTelegramBot(token,external){
 const match=typeof token==='string'?TOKEN.exec(token):null;
 if(!match||typeof external!=='function')throw Error('invalid_bot');
 let result;try{result=await createTelegram(external,token).getMe();}catch(_){throw Error('bot_verification_failed');}
 if(result?.ok!==true||result.result?.is_bot!==true||!Number.isSafeInteger(result.result?.id)||String(result.result.id)!==match[1])throw Error('bot_verification_failed');
 // Do not return or log token or the untrusted provider response.
 return {id:String(result.result.id),is_bot:true};
}
module.exports={verifyTelegramBot};
