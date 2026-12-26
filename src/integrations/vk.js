'use strict';
const crypto=require('node:crypto');

function createVk(config,callFetch){
 const configured=Boolean(/^\d{1,15}$/.test(String(config.vkGroupId||''))&&config.vkAccessToken&&config.vkCallbackSecret&&config.vkConfirmationToken&&/^\d+\.\d+$/.test(String(config.vkApiVersion||'')));
 async function send(peerId,text){
  if(!configured)throw Error('channel_not_configured');if(!/^-?\d{1,20}$/.test(String(peerId)))throw Error('invalid_destination');
  const form=new URLSearchParams({peer_id:String(peerId),message:String(text),random_id:String(crypto.randomInt(1,0x7fffffff)),access_token:config.vkAccessToken,v:config.vkApiVersion});
  const response=await callFetch('https://api.vk.com/method/messages.send',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:form.toString(),redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw Object.assign(new Error('channel_send_failed'),{status:response.status});
  let payload;try{payload=await response.json();}catch(_){throw Error('invalid_response');}
  if(payload?.error||!Number.isSafeInteger(Number(payload?.response)))throw Error('channel_send_failed');
  return {ok:true,messageId:String(payload.response)};
 }
 function verifyCallback(payload){
  return configured&&payload&&String(payload.group_id)===String(config.vkGroupId)&&typeof payload.secret==='string'&&safeEqual(payload.secret,config.vkCallbackSecret);
 }
 function parseMessage(payload){
  if(!verifyCallback(payload)||payload.type!=='message_new')return null;
  const message=payload.object?.message||payload.object;
  if(!message||message.out===1||!Number.isSafeInteger(Number(message.peer_id)))return null;
  const peerId=String(message.peer_id),fromId=String(message.from_id||message.peer_id).slice(0,20);
  const text=typeof message.text==='string'&&message.text.trim()?message.text.trim().slice(0,4096):'[Вложение: откройте сообщение во VK для просмотра]';
  const eventId=typeof payload.event_id==='string'&&payload.event_id?payload.event_id:`${payload.group_id}:${message.id||crypto.createHash('sha256').update(JSON.stringify(message)).digest('hex')}`;
  return {channel:'vk',eventId:'vk:'+eventId,conversationId:'vk_'+peerId,address:peerId,providerConversationId:peerId,providerMessageId:String(message.id||eventId),name:'VK · '+fromId,senderName:'VK · '+fromId,text,aiEligible:typeof message.text==='string'&&!!message.text.trim(),at:Number(message.date)>0?new Date(Number(message.date)*1000).toISOString():new Date().toISOString()};
 }
 return {configured,send,verifyCallback,parseMessage,confirmationCode:()=>configured?config.vkConfirmationToken:''};
}
function safeEqual(left,right){const a=Buffer.from(String(left)),b=Buffer.from(String(right));return a.length===b.length&&crypto.timingSafeEqual(a,b);}
module.exports={createVk};
