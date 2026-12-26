'use strict';
const crypto=require('node:crypto');

function createWhatsApp(config,callFetch){
 const configured=Boolean(config.whatsappAccessToken&&/^\d{5,40}$/.test(config.whatsappPhoneNumberId)&&config.whatsappVerifyToken&&config.whatsappAppSecret&&/^v\d{1,3}\.\d+$/.test(config.whatsappApiVersion));
 function verifySignature(rawBody,header){
  if(!configured||!Buffer.isBuffer(rawBody)||typeof header!=='string'||!/^sha256=[a-f0-9]{64}$/i.test(header))return false;
  const expected='sha256='+crypto.createHmac('sha256',config.whatsappAppSecret).update(rawBody).digest('hex');
  return safeEqual(expected.toLowerCase(),header.toLowerCase());
 }
 function verifyChallenge(query){
  return configured&&query?.get('hub.mode')==='subscribe'&&safeEqual(query.get('hub.verify_token')||'',config.whatsappVerifyToken)?query.get('hub.challenge'):null;
 }
 function parsePayload(payload){
  if(!configured||!payload||!Array.isArray(payload.entry))return [];
  const messages=[];
  for(const entry of payload.entry){
   for(const change of entry?.changes||[]){
    if(change?.field!=='messages'||!change.value||String(change.value.metadata?.phone_number_id||'')!==String(config.whatsappPhoneNumberId))continue;
    const contacts=Array.isArray(change.value.contacts)?change.value.contacts:[];
    for(const message of Array.isArray(change.value.messages)?change.value.messages:[]){
     if(typeof message?.id!=='string'||typeof message.from!=='string'||!/^\d{5,20}$/.test(message.from))continue;
     const contact=contacts.find(item=>item?.wa_id===message.from),profile=typeof contact?.profile?.name==='string'?contact.profile.name.slice(0,100):'';
     const text=message.type==='text'&&typeof message.text?.body==='string'?message.text.body.trim().slice(0,4096):'[Вложение: откройте WhatsApp Business для просмотра]';
     const time=Number(message.timestamp),at=Number.isFinite(time)&&time>0&&time<8640000000?new Date(time*1000).toISOString():new Date().toISOString();
     messages.push({channel:'whatsapp',eventId:'whatsapp:'+message.id,conversationId:'wa_'+message.from,address:message.from,providerConversationId:message.from,providerMessageId:message.id,name:profile||'WhatsApp · '+message.from,senderName:profile||'WhatsApp · '+message.from,text,aiEligible:message.type==='text'&&typeof message.text?.body==='string'&&!!message.text.body.trim(),at});
    }
   }
  }
  return messages;
 }
 async function send(to,text){
  if(!configured)throw Error('channel_not_configured');if(!/^\d{5,20}$/.test(String(to)))throw Error('invalid_destination');const clean=String(text||'').trim();if(!clean||clean.length>4096)throw Error('invalid_message');
  const response=await callFetch(`https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+config.whatsappAccessToken},body:JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',to:String(to),type:'text',text:{preview_url:false,body:clean}}),redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw Object.assign(new Error('channel_send_failed'),{status:response.status});
  let payload;try{payload=await response.json();}catch(_){throw Error('invalid_response');}
  const id=payload?.messages?.[0]?.id;if(typeof id!=='string'||!id)throw Error('channel_send_failed');
  return {ok:true,messageId:id};
 }
 return {configured,verifySignature,verifyChallenge,parsePayload,send};
}
function safeEqual(left,right){const a=Buffer.from(String(left)),b=Buffer.from(String(right));return a.length===b.length&&crypto.timingSafeEqual(a,b);}
module.exports={createWhatsApp};
