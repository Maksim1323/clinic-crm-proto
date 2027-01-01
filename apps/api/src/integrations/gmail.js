'use strict';
const {simpleParser}=require('mailparser');

function createGmail(config,callFetch){
 const configured=Boolean(normalizeAddress(config.gmailAddress)&&config.gmailClientId&&config.gmailClientSecret&&config.gmailRefreshToken);
 let accessToken='',accessTokenExpiry=0,tokenPromise=null;
 async function refreshAccessToken(){
  if(!configured)throw Error('channel_not_configured');
  if(accessToken&&accessTokenExpiry>Date.now()+60000)return accessToken;
  if(!tokenPromise)tokenPromise=(async()=>{
   const response=await callFetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:config.gmailClientId,client_secret:config.gmailClientSecret,refresh_token:config.gmailRefreshToken,grant_type:'refresh_token'}).toString(),redirect:'error',signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw Error('gmail_oauth_failed');
   let data;try{data=await response.json();}catch(_){throw Error('invalid_response');}
   if(typeof data.access_token!=='string'||!data.access_token||!Number.isFinite(Number(data.expires_in)))throw Error('invalid_response');
   accessToken=data.access_token;accessTokenExpiry=Date.now()+Number(data.expires_in)*1000;return accessToken;
  })().finally(()=>{tokenPromise=null;});
  return tokenPromise;
 }
 async function api(path,{method='GET',body}={}){
  const token=await refreshAccessToken();
  const response=await callFetch('https://gmail.googleapis.com/gmail/v1/users/me/'+path,{method,headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(25000)});
  if(!response.ok){if(response.status===404&&path.startsWith('history'))throw Error('gmail_history_expired');throw Object.assign(new Error('gmail_api_failed'),{status:response.status});}
  try{return await response.json();}catch(_){throw Error('invalid_response');}
 }
 async function profile(){const result=await api('profile');if(typeof result.historyId!=='string'||!result.historyId)throw Error('invalid_response');const emailAddress=normalizeAddress(result.emailAddress);if(!emailAddress||emailAddress!==normalizeAddress(config.gmailAddress))throw Error('gmail_account_mismatch');return {historyId:result.historyId,emailAddress};}
 async function listHistory(startHistoryId,maxResults=100,pageToken=''){
  if(!/^\d{1,30}$/.test(String(startHistoryId)))throw Error('invalid_gmail_cursor');
  const query=new URLSearchParams({startHistoryId:String(startHistoryId),historyTypes:'messageAdded',labelId:'INBOX',maxResults:String(Math.min(100,Math.max(1,maxResults)))});if(pageToken)query.set('pageToken',String(pageToken));
  const result=await api('history?'+query.toString()),ids=new Map();
  for(const entry of result.history||[])for(const added of entry.messagesAdded||[]){const message=added.message;if(typeof message?.id==='string'&&(!Array.isArray(message.labelIds)||message.labelIds.includes('INBOX')))ids.set(message.id,{id:message.id,threadId:message.threadId||''});}
  if(typeof result.historyId!=='string'||!/^[0-9]{1,30}$/.test(result.historyId))throw Error('invalid_response');
  return {historyId:result.historyId,messages:[...ids.values()],nextPageToken:typeof result.nextPageToken==='string'?result.nextPageToken:''};
 }
 async function readMessage(id){
  if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(id))throw Error('invalid_gmail_message_id');
  const result=await api('messages/'+encodeURIComponent(id)+'?format=raw');
  if(typeof result.raw!=='string'||result.raw.length>8*1024*1024)throw Error('invalid_response');
  const parsed=await simpleParser(Buffer.from(result.raw,'base64url'),{skipHtmlToText:false});
  const from=parsed.from?.value?.[0],address=normalizeAddress(from?.address);
  if(!address||address===normalizeAddress(config.gmailAddress))return null;
  const body=typeof parsed.text==='string'?parsed.text.trim():'';
  const text=(body||'[Письмо без текстовой части]')+(parsed.attachments?.length?'\n[Вложение: '+parsed.attachments.length+' файл(а/ов); содержимое не открыто]':'');
  const references=(Array.isArray(parsed.references)?parsed.references:typeof parsed.references==='string'?parsed.references.split(/\s+/).filter(Boolean):[]).map(cleanMessageId).filter(Boolean);
  const threadId=typeof result.threadId==='string'?result.threadId:'';const messageId=cleanMessageId(parsed.messageId);
  if(!threadId)return null;
  return {channel:'gmail',eventId:'gmail:'+id,conversationId:'gmail_'+hash(threadId),address,providerConversationId:threadId,providerMessageId:messageId||id,replyToMessageId:messageId,references:references.slice(-20),subject:cleanSubject(parsed.subject||''),aiEligible:!!body,name:from?.name?String(from.name).slice(0,100)+' · Gmail':'Gmail · '+address,senderName:from?.name?String(from.name).slice(0,100):address,text:text.slice(0,4096),at:parsed.date instanceof Date&&!Number.isNaN(parsed.date.getTime())?parsed.date.toISOString():new Date().toISOString()};
 }
 async function send({to,threadId,replyToMessageId,references,subject,text}){
  if(!configured)throw Error('channel_not_configured');const recipient=normalizeAddress(to),thread=String(threadId||'');if(!recipient||!/^[A-Za-z0-9_-]{1,200}$/.test(thread))throw Error('invalid_email_destination');
  const clean=String(text||'').trim();if(!clean||clean.length>4096)throw Error('invalid_message');
  const safeSubject=cleanSubject(subject||'');const replySubject=/^(?:re|fw|fwd):/i.test(safeSubject)?safeSubject:'Re: '+safeSubject;
  const senderDomain=normalizeAddress(config.gmailAddress).split('@').at(-1),rfcMessageId=`<crm-${require('node:crypto').randomUUID()}@${senderDomain}>`;
  const headers=[`From: ${formatAddress(config.gmailAddress)}`,`To: ${formatAddress(recipient)}`,`Subject: ${encodeHeader(replySubject)}`,`Message-ID: ${rfcMessageId}`,'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64'];
  const inReply=cleanMessageId(replyToMessageId);if(inReply)headers.push(`In-Reply-To: ${inReply}`);
  const refs=(Array.isArray(references)?references:[]).map(cleanMessageId).filter(Boolean).slice(-20);if(inReply&&!refs.includes(inReply))refs.push(inReply);if(refs.length)headers.push(`References: ${refs.join(' ')}`);
  const encodedBody=Buffer.from(clean,'utf8').toString('base64').replace(/.{1,76}/g,'$&\r\n').trim();
  const raw=Buffer.from(headers.join('\r\n')+'\r\n\r\n'+encodedBody,'utf8').toString('base64url');
  const result=await api('messages/send',{method:'POST',body:{raw,threadId:thread}});
  if(typeof result.id!=='string'||!result.id)throw Error('gmail_send_failed');return {ok:true,messageId:result.id,replyMessageId:rfcMessageId};
 }
 return {configured,profile,listHistory,readMessage,send};
}
function normalizeAddress(value){if(typeof value!=='string')return '';const address=value.trim().toLowerCase();if(address.length>254||/[\r\n\s<>]/.test(address)||!/^[-a-z0-9.!#$%&'*+/=?^_`{|}~]+@[-a-z0-9.]+\.[a-z]{2,}$/i.test(address))return '';return address;}
function formatAddress(value){const address=normalizeAddress(value);if(!address)throw Error('invalid_email_address');return '<'+address+'>';}
function cleanMessageId(value){if(typeof value!=='string')return '';const item=value.trim().replace(/[\r\n]/g,'');if(item.length>998||!/^<[^<>\s]+>$/.test(item))return '';return item;}
function cleanSubject(value){return String(value||'').replace(/[\r\n\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,240);}
function encodeHeader(value){return /^[\x20-\x7e]*$/.test(value)?value:'=?UTF-8?B?'+Buffer.from(value,'utf8').toString('base64')+'?=';}
function hash(value){return require('node:crypto').createHash('sha256').update(value).digest('hex').slice(0,32);}
module.exports={createGmail,normalizeAddress,cleanMessageId,cleanSubject};
