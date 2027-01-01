'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{overview,withheld}=require('../apps/api/src/workflow/management-overview');
test('manager-facing placeholder returns no counts pending privacy review',()=>{const result=withheld();assert.equal(result.privacy,'withheld_pending_privacy_review');assert(Object.values(result.metrics).every(v=>v===null));assert.equal(result.minimumGroupSize,null);});
test('manager overview shows only coarsened real counts and marks missing integrations',()=>{
 const s={conversations:{},manualTasks:{}};for(let i=0;i<11;i++)s.conversations[i]={name:'PRIVATE PATIENT',patient:{phone:'PRIVATE PHONE'},mode:i<6?'waiting':'ai',messages:[{text:'PRIVATE MESSAGE'}]};for(let i=0;i<12;i++)s.manualTasks[i]={title:'PRIVATE TASK',assigneeUserId:'PRIVATE USER',done:i>7,dueAt:i<6?'2020-01-01T00:00:00Z':'2099-01-01T00:00:00Z'};
 const o=overview(s,Date.parse('2026-01-01T00:00:00Z'));assert.deepEqual(o.metrics,{conversations:{from:10,to:14},awaitingEmployee:{from:5,to:9},openTasks:{from:5,to:9},overdueTasks:{from:5,to:9}});for(const value of ['PRIVATE PATIENT','PRIVATE PHONE','PRIVATE MESSAGE','PRIVATE TASK','PRIVATE USER'])assert(!JSON.stringify(o).includes(value));for(const key of ['revenue','conversion','visits','quality','causal_analysis'])assert(o.unavailable.includes(key));
 assert.equal(overview({conversations:{a:{mode:'waiting'}},manualTasks:{}},Date.now()).metrics.awaitingEmployee,null);assert.throws(()=>overview({},NaN),/invalid_time/);
});
