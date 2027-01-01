'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {readiness,readyToEnable}=require('../apps/api/src/workflow/restricted-role-routes');
const manager='u_'+'a'.repeat(32),staff='u_'+'b'.repeat(32);
const state=()=>({staffUsers:{[manager]:{id:manager,role:'manager',active:true},[staff]:{id:staff,role:'operator',active:true}},manualTasks:{},manualPatients:{},conversations:{}});
test('restricted role rollout allows a clean store or a fresh install',()=>{
 const s=state(),report=readiness(s,{defaultAssignee:'',rules:[]});assert.equal(readyToEnable(report),true);
 const fresh=readiness({staffUsers:{},manualTasks:{},manualPatients:{},conversations:{}},{defaultAssignee:'',rules:[]});assert.equal(readyToEnable(fresh),true);
});
test('restricted role rollout blocks manager-owned work and AI assignments without changing data',()=>{
 const s=state();s.manualTasks.task={assigneeUserId:manager,done:true};s.manualPatients.patient={assigneeUserId:manager};s.conversations.chat={assigneeUserId:manager};
 const report=readiness(s,{defaultAssignee:manager,rules:[{assigneeUserId:manager}]});
 assert.deepEqual(report,{hasUsers:true,activeManagers:1,managerTasks:1,managerPatients:1,managerConversations:1,managerDefaultAssignee:1,managerRuleAssignees:1});assert.equal(readyToEnable(report),false);
 assert.equal(s.manualTasks.task.assigneeUserId,manager);assert.equal(s.manualPatients.patient.assigneeUserId,manager);assert.equal(s.conversations.chat.assigneeUserId,manager);
});
test('restricted role rollout requires an active manager when accounts already exist',()=>{
 const s=state();s.staffUsers[manager].active=false;assert.equal(readyToEnable(readiness(s,{rules:[]})),false);
});
