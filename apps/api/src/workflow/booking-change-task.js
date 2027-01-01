'use strict';
// Records a staff follow-up, never a booking action. The scheduling system is
// not connected, so dates, appointment state and availability are not inferred.
const crypto=require('node:crypto'),manual=require('./manual-records'),conversationRef=require('./conversation-ref');
const SOURCE='Запрос изменения записи';
function ensureBookingChangeTask(state,chat){
 const patientId=conversationRef.reference(chat);if(!patientId)throw Error('invalid_booking_follow_up');
 const existing=Object.values(state.manualTasks||{}).find(t=>t.patientId===patientId&&t.source===SOURCE&&!t.done);
 if(existing)return existing.id;
 const id='t_'+crypto.randomUUID().replaceAll('-','');
 const selected=state.staffUsers?.[chat.assigneeUserId];
 const assignee=selected?.active&&selected.role!=='manager'?selected.id:'';
 const result=manual.save(state,'task',id,{expectedVersion:null,record:{title:'Проверить вопрос по существующей записи',assigneeUserId:assignee,patientId,dueAt:null,due:'без срока',source:SOURCE,done:false}},{id:'system',name:'Система',role:'manager'});
 if(result.status!==200)throw Error('booking_follow_up_failed');
 return id;
}
module.exports={ensureBookingChangeTask,SOURCE};
