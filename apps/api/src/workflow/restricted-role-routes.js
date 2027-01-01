'use strict';
// Role boundary for the restricted staff-access profile. Deny by default and
// re-check on every transaction; the UI is never an authorization boundary.
const conversationPath='(?:-?\\d{1,20}|(?:vk|wa)_-?\\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})';
function allowed(role,method,path){
 if(role==='administrator'||role==='curator')return true;
 if(method==='GET'&&path==='/api/auth/me'||method==='POST'&&['/api/auth/logout','/api/auth/password'].includes(path))return true;
 if(role==='manager'){
  // The user explicitly accepts that a manager who resets staff passwords can
  // impersonate them. The restriction is per account, not against an insider.
  if(method==='GET'&&['/api/staff','/api/manage/staff','/api/manage/staff-credentials'].includes(path))return true;
  if(method==='POST'&&['/api/manage/staff','/api/manage/staff-batch'].includes(path))return true;
  if(['POST','DELETE'].includes(method)&&/^\/api\/manage\/staff\/u_[a-f0-9]{32}$/.test(path))return true;
  if(method==='GET'&&['/api/manage/ai-settings','/api/manage/integrations','/api/manage/overview','/api/manage/finance'].includes(path))return true;
  if(method==='PUT'&&path==='/api/manage/integrations')return true;
  if(method==='PUT'&&path==='/api/manage/finance')return true;
  if(method==='POST'&&path==='/api/manage/ai-settings/preview'||method==='PUT'&&path==='/api/manage/ai-settings')return true;
  return false;
 }
 if(role==='operator'){
  if(method==='GET'&&['/api/telegram/conversations','/api/operator/tasks'].includes(path))return true;
  if(method==='GET'&&new RegExp('^/api/telegram/conversations/'+conversationPath+'$').test(path))return true;
  if(method==='POST'&&new RegExp('^/api/telegram/conversations/'+conversationPath+'/(send|take|resume)$').test(path))return true;
  if(method==='POST'&&/^\/api\/operator\/tasks\/t_[a-f0-9]{32}\/complete$/.test(path))return true;
  return false;
 }
 return false;
}
// Staff account configuration is not a patient-data DTO: personal card display
// settings can contain patient and chat references, even for a manager.
function staffAccount(user){return {id:user.id,login:user.login,name:user.name,role:user.role,active:user.active,passwordRevision:user.passwordRevision||null};}
function readiness(state,config={}){
 const users=Object.values(state.staffUsers||{}),managerIds=new Set(users.filter(u=>u.role==='manager').map(u=>u.id)),rules=Array.isArray(config.rules)?config.rules:[];
 const assigned=items=>items.filter(item=>managerIds.has(item.assigneeUserId)).length;
 return {
  hasUsers:users.length>0,
  activeManagers:users.filter(u=>u.role==='manager'&&u.active).length,
  managerTasks:assigned(Object.values(state.manualTasks||{})),
  managerPatients:assigned(Object.values(state.manualPatients||{})),
  managerConversations:assigned(Object.values(state.conversations||{})),
  managerDefaultAssignee:managerIds.has(config.defaultAssignee)?1:0,
  managerRuleAssignees:rules.filter(rule=>managerIds.has(rule.assigneeUserId)).length
 };
}
function readyToEnable(result){return (!result.hasUsers||result.activeManagers>0)&&result.managerTasks===0&&result.managerPatients===0&&result.managerConversations===0&&result.managerDefaultAssignee===0&&result.managerRuleAssignees===0;}
function operatorTask(task){return {id:task.id,title:task.title,dueAt:task.dueAt||null,due:task.due||'без срока',done:!!task.done,version:task.version};}
function operatorConversation(c,user,autoEnabled,waitingAiActive,channelConfigured=false,aiConfigured=false){return {id:c.id,channel:c.channel||'telegram',channelReference:require('./conversation-ref').reference(c),channelConfigured,aiConfigured,name:c.name,messages:c.messages.map(m=>({id:m.id,direction:m.direction,text:m.text,at:m.at,author:m.author,channel:m.channel||c.channel||'telegram'})),mode:c.mode||'ai',handoff:c.handoff?{reason:c.handoff.reason||'',summary:c.handoff.summary||'',at:c.handoff.at||null}:null,autoEnabled,waitingAiActive,user:{id:user.id,name:user.name,role:user.role}};}
module.exports={allowed,staffAccount,readiness,readyToEnable,operatorTask,operatorConversation};
