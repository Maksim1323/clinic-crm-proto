'use strict';
const CONVERSATION_ID=/^(?:-?\d{1,20}|(?:vk|wa)_-?\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})$/;
const REF_ID=/^(?:p_[a-f0-9]{32}|tg_-?\d{1,20}|(?:vk|wa)_-?\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})$/;
function validConversationId(value){return typeof value==='string'&&CONVERSATION_ID.test(value);}
function fromReference(value){
 if(typeof value!=='string')return '';
 if(/^tg_-?\d{1,20}$/.test(value))return value.slice(3);
 return validConversationId(value)?value:'';
}
function reference(conversation){
 if(!conversation||typeof conversation.id!=='string')return '';
 return conversation.channel==='telegram'||(!conversation.channel&&/^-?\d{1,20}$/.test(conversation.id))?'tg_'+conversation.id:validConversationId(conversation.id)?conversation.id:'';
}
module.exports={CONVERSATION_ID,REF_ID,validConversationId,fromReference,reference};
