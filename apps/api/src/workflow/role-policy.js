'use strict';
// Draft policy for the next role-integration stage. This module does not grant
// access and is not wired to the HTTP server. Routes must enforce the policy
// inside the same transaction as the action, not just hide UI controls.
const ROLES=Object.freeze(['administrator','curator','manager','operator']);
const actions=Object.freeze({
  'session':ROLES,
  'chat:list':['administrator','curator','operator'],
  'chat:read':['administrator','curator','operator'],
  'chat:send':['administrator','curator','operator'],
  'chat:take':['administrator','curator','operator'],
  'chat:resume':['administrator','curator','operator'],
  'chat:assign':['administrator','curator','operator'],
  'patient:search':['administrator','curator'],
  'patient:read':['administrator','curator'],
  'patient:write':['administrator','curator'],
  'task:list':['administrator','curator','operator'],
  'task:write':['administrator','curator','operator'],
  'manage:privacy-safe-tasks':['manager'],
  'assistant:search-patient':['administrator','curator'],
  'assistant:chat-summary':['administrator','curator','operator'],
  'assistant:task-proposal':['administrator','curator','operator'],
  'manage:staff':['manager'],
  'manage:ai-settings':['manager'],
  'manage:aggregate-dashboard':['manager'],
  'manage:processes':['manager']
});
function can(role,action){return Object.hasOwn(actions,action)&&actions[action].includes(role);}
// An operator only receives tasks currently assigned to them. A manager's
// task access must use a separately designed, privacy-safe representation;
// raw titles, patient links and assignee labels may contain personal data.
function canAccessTask(role,userId,task){
 if(!task||!userId)return false;
 if(role==='operator')return task.assigneeUserId===userId;
 if(role==='administrator'||role==='curator')return true;
 return false;
}
module.exports={ROLES,can,canAccessTask};
