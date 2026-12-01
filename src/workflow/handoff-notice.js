'use strict';
const {EMERGENCY_RESPONSE}=require('./waiting');
// Shared wording for the existing single-clinic worker and local experiments.
function queueHandoffNotice(c,job){
 const last=c.messages.filter(m=>m.direction==='in').at(-1)?.text||'';
 const refuses=/(не\s+(?:хочу|буду|могу)\s+(?:указывать|оставлять|давать|сообщать|говорить|отвечать)|не спрашивайте|без вопросов|не нужен телефон|не звоните)/i.test(last);
 const sensitive=job.urgent||refuses||/Медицинский|Несовершеннолетний|Жалоба|Срочное/i.test(c.handoff?.reason||'');
 const askName=!sensitive&&!c.patient?.name,askPhone=!sensitive&&!c.patient?.phone;
 const text=job.urgent?EMERGENCY_RESPONSE:sensitive?'Ваш вопрос передан сотруднику. Если хотите, можете добавить организационные детали — они будут видны в диалоге.':askName?'Ваш вопрос передан сотруднику. Как к вам обращаться? Например: «Меня зовут Анна».'+(askPhone?' Если хотите, можете также указать телефон для связи.':''):'Ваш вопрос передан сотруднику. Есть ли ещё организационные детали, которые вы хотели бы сообщить?'+(askPhone?' Если хотите, можете также указать телефон для связи.':'');
 return {text,asked:askName||askPhone?{name:askName,phone:askPhone,left:2}:null};
}
module.exports={queueHandoffNotice};
