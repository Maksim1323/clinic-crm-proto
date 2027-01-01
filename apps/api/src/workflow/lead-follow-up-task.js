'use strict';
// Creates a staff follow-up for a first-contact booking/price inquiry. It does
// not message the patient or create/change an appointment.
const crypto=require('node:crypto');
const manual=require('./manual-records');
const identity=require('./identity');
const conversationRef=require('./conversation-ref');
const {requestKind}=require('./intake');
const {bookingQuestion,trigger}=require('./triage');
const {emergency}=require('./waiting');
const SOURCE='Автоматизация · новое обращение';
const SLA_MS=15*60*1000;
function shouldCreateLeadFollowUp(isNewConversation,text){
  return isNewConversation===true&&typeof text==='string'&&Boolean(requestKind(text))&&!bookingQuestion(text)&&!trigger(text)&&!emergency(text);
}
function ensureLeadFollowUpTask(state,chat,{assigneeUserId='',now=Date.now(),restrictManagerTasks=false}={}){
 const patientId=conversationRef.reference(chat);
 if(!patientId||!Number.isFinite(now))throw Error('invalid_lead_follow_up');
 const existing=Object.values(state.manualTasks||{}).find(task=>task.patientId===patientId&&task.source===SOURCE);
 if(existing)return {created:false,id:existing.id,dueAt:existing.dueAt||null};
 const selected=state.staffUsers?.[assigneeUserId];
 const assignee=selected?.active&&(!restrictManagerTasks||selected.role!=='manager')?selected:null;
 const id='t_'+crypto.randomUUID().replaceAll('-',''),dueAt=new Date(now+SLA_MS).toISOString();
 const result=manual.save(state,'task',id,{expectedVersion:null,record:{
  title:'Связаться с новым обращением в течение 15 минут',
  patientId,
  assigneeUserId:assignee?.id||'',
  assignee:assignee?.name||'—',
  dueAt,
  due:'в течение 15 минут',
  done:false,
  source:SOURCE
 }},null);
 if(result.status!==200)throw Error('lead_follow_up_failed');
 identity.audit(state,{id:'system',name:'Система'},'lead_followup_task_created','task',id);
 return {created:true,id,dueAt};
}
module.exports={shouldCreateLeadFollowUp,ensureLeadFollowUpTask,SOURCE,SLA_MS};
