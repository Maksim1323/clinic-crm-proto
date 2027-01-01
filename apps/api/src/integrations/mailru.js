'use strict';
const {ImapFlow}=require('imapflow');
const nodemailer=require('nodemailer');
const {simpleParser}=require('mailparser');
const {normalizeAddress,cleanMessageId,cleanSubject}=require('./gmail');

function createMailru(config,options={}){
 const Flow=options.ImapFlow||ImapFlow,makeTransport=options.createTransport||nodemailer.createTransport;
 const address=normalizeAddress(config.mailruAddress),configured=Boolean(address&&config.mailruAppPassword);
 const transport=configured?makeTransport({host:'smtp.mail.ru',port:465,secure:true,auth:{user:address,pass:config.mailruAppPassword},connectionTimeout:20000,greetingTimeout:15000,socketTimeout:30000}):null;
 async function poll(cursor,maxMessages=25){
  if(!configured)throw Error('channel_not_configured');
  const client=new Flow({host:'imap.mail.ru',port:993,secure:true,auth:{user:address,pass:config.mailruAppPassword},logger:false,socketTimeout:20000,greetingTimeout:15000});
  let lock;
  try{
   await client.connect();lock=await client.getMailboxLock('INBOX',{readOnly:true});const mailbox=client.mailbox;
   if(!mailbox||!Number.isSafeInteger(mailbox.uidNext)||mailbox.uidNext<1)throw Error('mailru_mailbox_unavailable');
   const uidValidity=String(mailbox.uidValidity||''),lastAvailable=mailbox.uidNext-1;
   if(!cursor||String(cursor.uidValidity)!==uidValidity)return {cursor:{uidValidity,lastUid:lastAvailable},messages:[],reset:true};
   const lastUid=Number.isSafeInteger(cursor.lastUid)&&cursor.lastUid>=0?cursor.lastUid:0,start=lastUid+1,end=Math.min(lastAvailable,start+Math.max(1,maxMessages)-1);
   if(start>end)return {cursor:{uidValidity,lastUid:lastAvailable},messages:[],reset:false};
   const parsed=[];
   for await(const item of client.fetch(`${start}:${end}`,{uid:true,source:true,internalDate:true},{uid:true})){
    if(!Buffer.isBuffer(item.source)||item.source.length>8*1024*1024)continue;
    const mail=await simpleParser(item.source,{skipHtmlToText:false}),from=mail.from?.value?.[0],sender=normalizeAddress(from?.address);
    if(!sender||sender===address)continue;
    const refs=Array.isArray(mail.references)?mail.references:typeof mail.references==='string'?mail.references.split(/\s+/).filter(Boolean):[];
    const content=(typeof mail.text==='string'&&mail.text.trim()?mail.text.trim():'[Письмо без текстовой части]')+(mail.attachments?.length?'\n[Вложение: '+mail.attachments.length+' файл(а/ов); содержимое не открыто]':'');
    const date=mail.date instanceof Date&&!Number.isNaN(mail.date.getTime())?mail.date:item.internalDate instanceof Date?item.internalDate:new Date();
    parsed.push({uid:item.uid,eventId:'mailru:'+uidValidity+':'+item.uid,messageId:cleanMessageId(mail.messageId)||`<mailru-${uidValidity}-${item.uid}@local.invalid>`,inReplyTo:cleanMessageId(mail.inReplyTo),references:refs.slice(-20).map(cleanMessageId).filter(Boolean),address:sender,senderName:from?.name?String(from.name).slice(0,100):sender,subject:cleanSubject(mail.subject||''),text:content.slice(0,4096),aiEligible:!!mail.text?.trim(),at:date.toISOString()});
   }
   parsed.sort((a,b)=>a.uid-b.uid);
   return {cursor:{uidValidity,lastUid:end},messages:parsed,reset:false};
  }finally{
   try{lock?.release();}catch(_){}
   try{if(client.usable)await client.logout();}catch(_){}
  }
 }
 async function send({to,subject,inReplyTo,references,text}){
  if(!configured)throw Error('channel_not_configured');const recipient=normalizeAddress(to),body=String(text||'').trim();if(!recipient||!body||body.length>4096)throw Error('invalid_email_destination');
  const safeSubject=cleanSubject(subject||''),replySubject=/^(?:re|fw|fwd):/i.test(safeSubject)?safeSubject:'Re: '+safeSubject;
  const refs=(Array.isArray(references)?references:[]).map(cleanMessageId).filter(Boolean).slice(-20),reply=cleanMessageId(inReplyTo);if(reply&&!refs.includes(reply))refs.push(reply);
  const result=await transport.sendMail({from:address,to:recipient,subject:replySubject,text:body,...(reply?{inReplyTo:reply}:{}),...(refs.length?{references:refs}:{})});
  if(typeof result.messageId!=='string'||!result.messageId)throw Error('mailru_send_failed');return {ok:true,messageId:result.messageId};
 }
 function close(){try{transport?.close();}catch(_){}}
 return {configured,poll,send,close};
}
module.exports={createMailru};
