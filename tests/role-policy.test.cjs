'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {ROLES,can,canAccessTask}=require('../apps/api/src/workflow/role-policy');
test('draft policy denies unknown roles and actions',()=>{
 assert.deepEqual(ROLES,['administrator','curator','manager','operator']);
 assert.equal(can('unknown','session'),false);assert.equal(can('manager','unknown'),false);assert.equal(can('operator','toString'),false);
});
test('manager cannot use patient cards or participate in chats',()=>{
 for(const action of ['chat:list','chat:read','chat:send','chat:take','chat:resume','chat:assign','patient:search','patient:read','patient:write','assistant:search-patient','assistant:chat-summary','assistant:task-proposal'])assert.equal(can('manager',action),false,action);
 for(const action of ['task:list','task:write'])assert.equal(can('manager',action),false,action);
 for(const action of ['manage:staff','manage:ai-settings','manage:aggregate-dashboard','manage:processes','manage:privacy-safe-tasks'])assert.equal(can('manager',action),true,action);
});
test('operator is limited to communication and their assigned tasks',()=>{
 for(const action of ['chat:list','chat:read','chat:send','chat:take','chat:resume','chat:assign','task:list','task:write'])assert.equal(can('operator',action),true,action);
 for(const action of ['patient:search','patient:read','patient:write','assistant:search-patient','manage:staff','manage:ai-settings','manage:aggregate-dashboard','manage:processes'])assert.equal(can('operator',action),false,action);
 const a={assigneeUserId:'a'},b={assigneeUserId:'b'};assert(canAccessTask('operator','a',a));assert(!canAccessTask('operator','a',b));assert(!canAccessTask('operator','a',{}));assert(!canAccessTask('operator','',a));assert(!canAccessTask('manager','a',a));assert(canAccessTask('curator','a',b));
});
