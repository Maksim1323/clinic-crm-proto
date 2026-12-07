'use strict';
// Internal testing boundary: deny by default and re-check on every transaction.
// This does not grant production access. The operator and manager interfaces
// need additional work before this mode can be enabled outside disposable tests.
function allowed(role,method,path){
 if(role==='administrator'||role==='curator')return true;
 if(method==='GET'&&path==='/api/auth/me'||method==='POST'&&['/api/auth/logout','/api/auth/password'].includes(path))return true;
 if(role==='manager'){
  // The user explicitly accepts that a manager who resets staff passwords can
  // impersonate them. The restriction is per account, not against an insider.
  if(method==='GET'&&['/api/staff','/api/manage/staff','/api/manage/staff-credentials'].includes(path))return true;
  if(method==='POST'&&['/api/manage/staff','/api/manage/staff-batch'].includes(path))return true;
  if(['POST','DELETE'].includes(method)&&/^\/api\/manage\/staff\/u_[a-f0-9]{32}$/.test(path))return true;
  if(method==='GET'&&['/api/manage/ai-settings','/api/manage/overview','/api/manage/finance'].includes(path))return true;
  if(method==='PUT'&&path==='/api/manage/finance')return true;
  if(method==='POST'&&path==='/api/manage/ai-settings/preview'||method==='PUT'&&path==='/api/manage/ai-settings')return true;
  return false;
 }
 if(role==='operator'){
  if(method==='GET'&&['/api/telegram/conversations','/api/operator/tasks'].includes(path))return true;
  if(method==='GET'&&/^\/api\/telegram\/conversations\/-?\d{1,20}$/.test(path))return true;
  if(method==='POST'&&/^\/api\/telegram\/conversations\/-?\d{1,20}\/(send|take|resume)$/.test(path))return true;
  if(method==='POST'&&/^\/api\/operator\/tasks\/t_[a-f0-9]{32}\/complete$/.test(path))return true;
  return false;
 }
 return false;
}
// Staff account configuration is not a patient-data DTO: personal card display
// settings can contain patient and chat references, even for a manager.
function staffAccount(user){return {id:user.id,login:user.login,name:user.name,role:user.role,active:user.active,passwordRevision:user.passwordRevision||null};}
function operatorTask(task){return {id:task.id,title:task.title,dueAt:task.dueAt||null,due:task.due||'без срока',done:!!task.done,version:task.version};}
function operatorConversation(c,user,autoEnabled,waitingAiActive){return {id:c.id,name:c.name,messages:c.messages.map(m=>({id:m.id,direction:m.direction,text:m.text,at:m.at,author:m.author})),mode:c.mode||'ai',handoff:c.handoff?{reason:c.handoff.reason||'',summary:c.handoff.summary||'',at:c.handoff.at||null}:null,autoEnabled,waitingAiActive,user:{id:user.id,name:user.name,role:user.role}};}
module.exports={allowed,staffAccount,operatorTask,operatorConversation};
