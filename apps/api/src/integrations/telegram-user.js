'use strict';
const {TelegramClient,Logger}=require('teleproto');
const {StringSession}=require('teleproto/sessions');
const {NewMessage}=require('teleproto/events');

const MAX_ENTITIES=5000;
const SESSION=/^1[A-Za-z0-9+/_=-]{20,8192}$/;
const API_HASH=/^[a-f0-9]{32}$/i;
function normalizeUpdateState(value){
 if(!value||typeof value!=='object'||!Number.isSafeInteger(value.pts)||value.pts<0||!Number.isSafeInteger(value.qts)||value.qts<0||!Number.isSafeInteger(value.date)||value.date<0||!Number.isSafeInteger(value.seq)||value.seq<0||!value.channels||typeof value.channels!=='object'||Array.isArray(value.channels))return null;
 const channels={};for(const [id,pts] of Object.entries(value.channels)){if(!/^\d{1,24}$/.test(id)||!Number.isSafeInteger(pts)||pts<0)return null;channels[id]=pts;}
 const state={pts:value.pts,qts:value.qts,date:value.date,seq:value.seq,channels};
 if(value.channelMessageIds&&typeof value.channelMessageIds==='object'&&!Array.isArray(value.channelMessageIds)){const ids={};for(const [id,messageId] of Object.entries(value.channelMessageIds)){if(/^\d{1,24}$/.test(id)&&Number.isSafeInteger(messageId)&&messageId>=0)ids[id]=messageId;}state.channelMessageIds=ids;}
 return state;
}
function normalizeEntityRow(row){
 if(!Array.isArray(row)||row.length<2)return null;
 const id=String(row[0]??''),hash=String(row[1]??'0');if(!/^-?\d{1,24}$/.test(id)||! /^-?\d{1,80}$/.test(hash))return null;
 return [id,hash,...[row[2],row[3],row[4]].map(value=>value==null?'':String(value).replace(/[\r\n\u0000-\u001f\u007f]/g,' ').slice(0,300))];
}
function normalizeIncomingUpdate(event){
 const message=event?.message,peer=message?.peerId;
 if(!event?.isPrivate||!message||message.out||peer?.className!=='PeerUser')return null;
 const peerId=String(peer.userId??''),messageId=Number(message.id);if(!/^\d{1,20}$/.test(peerId)||!Number.isSafeInteger(messageId)||messageId<1)return null;
 const content=typeof message.message==='string'?message.message.trim().slice(0,4096):'',sender=message.sender;
 const senderName=[sender?.firstName,sender?.lastName].filter(value=>typeof value==='string'&&value.trim()).join(' ').replace(/[\r\n\u0000-\u001f\u007f]/g,' ').slice(0,100);
 const date=Number(message.date),at=Number.isFinite(date)&&date>0?new Date(date*1000).toISOString():new Date().toISOString();
 return {channel:'telegram',eventId:`telegram-user:${peerId}:${messageId}`,conversationId:peerId,address:peerId,providerConversationId:peerId,providerMessageId:String(messageId),name:senderName||`Telegram · ${peerId}`,senderName:senderName||undefined,text:content||'[Вложение: откройте Telegram для просмотра]',aiEligible:!!content,at};
}
function createTelegramUser(config,dependencies={}){
 const apiIdRaw=String(config.telegramApiId||''),apiHash=String(config.telegramApiHash||''),sessionValue=String(config.telegramSession||'');
 const apiId=/^\d{1,10}$/.test(apiIdRaw)?Number(apiIdRaw):0;
 const configured=Number.isSafeInteger(apiId)&&apiId>0&&apiId<=2147483647&&API_HASH.test(apiHash)&&SESSION.test(sessionValue);
 const makeSession=dependencies.createSession||((value,options)=>new StringSession(value,options));
 const makeClient=dependencies.createClient||((session,id,hash,options)=>new TelegramClient(session,id,hash,options));
 const MessageEvent=dependencies.NewMessage||NewMessage;
 const makeLogger=dependencies.createLogger||(()=>new Logger('none'));
 let client=null,connected=false,starting=null,closing=false,activeHooks=null,sessionRef=null;
 let persistChain=Promise.resolve(),retireChain=Promise.resolve(),inboundTail=Promise.resolve(),inboundFailed=false,entityPersistenceFailed=false;
 function notify(status){try{return Promise.resolve(activeHooks?.onStatus?.(status)).catch(()=>{});}catch(_){return Promise.resolve();}}
 function retire(issue='provider_unavailable'){
  inboundFailed=true;connected=false;const retired=client;client=null;sessionRef=null;
  if(!closing)notify({state:'attention',issue});
  if(retired){const task=Promise.resolve().then(()=>retired.destroy?.());retireChain=retireChain.then(()=>task).catch(()=>{});}
 }
 function enqueuePersistence(fn){
  const task=persistChain.then(fn);persistChain=task.catch(()=>{notify({state:'attention',issue:'provider_unavailable'});});return task;
 }
 function ready(){return !!(configured&&connected&&client&&client.disconnected!==true);}
 async function start(hooks={}){
  if(!configured)throw Error('telegram_user_not_configured');
  if(starting)return starting;
  if(client&&client.disconnected===true){const stale=client;client=null;connected=false;sessionRef=null;const task=Promise.resolve().then(()=>stale.destroy?.());retireChain=retireChain.then(()=>task).catch(()=>{});}
  if(client)return {ok:ready(),connected:ready()};
  activeHooks=hooks;closing=false;inboundFailed=false;entityPersistenceFailed=false;inboundTail=Promise.resolve();
  starting=(async()=>{
   await retireChain;await persistChain;
   const stored=await hooks.loadState?.()||{},session=makeSession(sessionValue,{maxEntities:MAX_ENTITIES});sessionRef=session;
   const entities=Array.isArray(stored.entities)?stored.entities.map(normalizeEntityRow).filter(Boolean).slice(-MAX_ENTITIES):[];
   if(session._entities instanceof Map){session._entities.clear();for(const row of entities)session._entities.set(row[0],row);}
   const initialState=normalizeUpdateState(stored.updateState);if(initialState)session.setUpdateState(initialState);
   let knownEntities=new Map(entities.map(row=>[row[0],row]));
   const originalSetUpdateState=session.setUpdateState.bind(session);
   session.setUpdateState=next=>{
    const normalized=next==null?null:normalizeUpdateState(next);originalSetUpdateState(normalized||undefined);
    const pendingInbound=inboundTail;
    if(typeof hooks.saveUpdateState==='function')enqueuePersistence(async()=>{await pendingInbound;if(inboundFailed||entityPersistenceFailed)return;await hooks.saveUpdateState(normalized);}).catch(()=>{});
   };
   const originalProcessEntities=session.processEntities.bind(session);
   session.processEntities=async value=>{
    try{await originalProcessEntities(value);}catch(error){entityPersistenceFailed=true;retire();throw error;}
    if(typeof hooks.saveEntities!=='function'||!(session._entities instanceof Map))return;
    const changed=[];
    for(const item of session._entities.values()){
     const row=normalizeEntityRow(item);if(!row)continue;const previous=knownEntities.get(row[0]);
     if(!previous||JSON.stringify(previous)!==JSON.stringify(row))changed.push(row);
    }
    if(changed.length){const batch=changed.slice(-MAX_ENTITIES);try{await enqueuePersistence(()=>hooks.saveEntities(batch));for(const row of batch)knownEntities.set(row[0],row);}catch(error){entityPersistenceFailed=true;retire();throw error;}}
   };
   const created=makeClient(session,apiId,apiHash,{connectionRetries:3,reconnectRetries:5,catchUp:true,sequentialUpdates:true,entityCache:{max:MAX_ENTITIES},deviceModel:'Clinic CRM',appVersion:'0.3.0',baseLogger:makeLogger()});
   client=created;
   const handler=async event=>{
    const normalized=normalizeIncomingUpdate(event);if(!normalized)return;
    const operation=inboundTail.then(()=>hooks.onMessage?.(normalized));
    inboundTail=operation.then(()=>undefined,()=>{retire();});
    await operation;
   };
   created.updates.on(new MessageEvent({incoming:true}),handler,{independent:true});
   created.updates.catch(()=>notify({state:'attention',issue:'provider_unavailable'}));
   created.onDisconnect?.(()=>{if(client!==created)return;connected=false;if(!closing)notify({state:'attention',issue:'provider_unavailable'});});
   created.onReconnect?.(()=>{Promise.resolve(created.isUserAuthorized?.()).then(authorized=>{if(client!==created)return;connected=authorized===true;if(!closing)notify({state:connected?'ready':'attention',issue:connected?'':'provider_unavailable'});}).catch(()=>{if(client!==created)return;connected=false;if(!closing)notify({state:'attention',issue:'provider_unavailable'});});});
   try{
    const transportReady=await created.connect();if(client!==created||closing)throw Error('connection_replaced');if(transportReady===false&&created.disconnected===true)throw Error('connection_failed');
    if(!await created.isUserAuthorized())throw Error('session_invalid');
    const account=await created.getMe();if(!account||account.bot!==false)throw Error('user_account_required');
    if(client!==created||closing)throw Error('connection_replaced');connected=true;await notify({state:'ready',issue:''});return {ok:true,connected:true};
   }catch(_){
    connected=false;if(client===created)client=null;
    try{await created.destroy?.();}catch(_){}
    sessionRef=null;if(!closing)await notify({state:'attention',issue:'provider_unavailable'});throw Error('telegram_user_connection_failed');
   }
  })().finally(()=>{starting=null;});
  return starting;
 }
 async function send(peerId,text){
  const id=String(peerId??'');if(!/^\d{1,20}$/.test(id))throw Error('invalid_destination');if(!ready())throw Error('telegram_user_not_ready');
  const result=await client.sendMessage(id,{message:String(text),parseMode:false});if(!Number.isSafeInteger(result?.id)||result.id<1)throw Error('telegram_send_failed');return {ok:true,messageId:String(result.id)};
 }
 async function flush(){await persistChain;}
 async function close(){closing=true;connected=false;const current=client;client=null;if(current){try{await current.destroy?.();}catch(_){}}await retireChain;await flush();starting=null;sessionRef=null;}
 return {configured,isReady:ready,needsStart:()=>configured&&!starting&&(!client||client.disconnected===true),start,send,close,flush,get session(){return sessionRef;}};
}
module.exports={createTelegramUser,normalizeIncomingUpdate,normalizeUpdateState,normalizeEntityRow};
