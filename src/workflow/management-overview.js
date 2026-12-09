'use strict';
// Experimental aggregate summary. Coarsening reduces disclosure but is NOT
// proof of anonymization against repeated queries or auxiliary data. The
// manager-facing API uses withheld() until a separate privacy review approves it.
function band(n){if(!Number.isSafeInteger(n)||n<5)return null;const lower=Math.floor(n/5)*5;return {from:lower,to:lower+4};}
function overview(state,now){
 if(!Number.isFinite(now))throw Error('invalid_time');
 const tasks=Object.values(state.manualTasks||{}),chats=Object.values(state.conversations||{});
 const overdue=tasks.filter(t=>!t.done&&typeof t.dueAt==='string'&&Number.isFinite(Date.parse(t.dueAt))&&Date.parse(t.dueAt)<now).length;
 return {period:'all_time',privacy:'coarsened_not_anonymity_guarantee',minimumGroupSize:5,metrics:{
   conversations:band(chats.length),awaitingEmployee:band(chats.filter(c=>c.mode==='waiting').length),
   openTasks:band(tasks.filter(t=>!t.done).length),overdueTasks:band(overdue)
 },unavailable:['revenue','expenses','balances','financial_plan','average_check','conversion','clinician_utilization','visits','cancellations','quality','causal_analysis']};
}
// Safe placeholder: the existing coarsened counts are not proven anonymous.
// Never calculate them when returning this response.
function withheld(){return {period:'all_time',privacy:'withheld_pending_privacy_review',minimumGroupSize:null,metrics:{conversations:null,awaitingEmployee:null,openTasks:null,overdueTasks:null},unavailable:['revenue','expenses','balances','financial_plan','average_check','conversion','clinician_utilization','visits','cancellations','quality','causal_analysis']};}
module.exports={overview,withheld};
