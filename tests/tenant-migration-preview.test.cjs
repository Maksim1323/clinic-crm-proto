'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {preview,counts}=require('../apps/api/src/storage/tenant-migration-preview');

test('rehearsal copies complete state into first organization without changing source',()=>{
 const original={updates:[4],conversations:{'42':{id:'42',messages:[{text:'synthetic'}]}},sends:{x:{status:'unknown'}},jobs:[{id:'pending'}],staffUsers:{u:{password:{hash:'fake'},preferences:{a:false}}},staffSessions:{h:{userId:'u'}},staffPasswordVault:{entries:{u:{data:'cipher'}}},manualPatients:{p:{note:'test'}},manualTasks:{t:{id:'t'}},audit:[{action:'x'}],unknownFeature:{nested:[null,{value:5}]}};
 const before=structuredClone(original), result=preview(original), first=result.organizations.first.state;
 assert.deepEqual(original,before);assert.deepEqual(first,before);assert.notEqual(first,original);first.unknownFeature.nested[1].value=42;assert.deepEqual(original,before);
 assert.deepEqual(counts(original),{conversations:1,messages:1,patients:1,tasks:1,staff:1,sessions:1,jobs:1,audit:1});
});
test('invalid state cannot be previewed; legacy missing jobs remains unchanged',()=>{
 for(const x of [null,{}, {updates:[],conversations:[],sends:{}},{updates:[],conversations:{},sends:[],jobs:[]},{updates:[],conversations:{},sends:{},jobs:{}}])assert.throws(()=>preview(x),/invalid_source/);
 const old={updates:[],conversations:{},sends:{},extra:'keep'};assert.deepEqual(preview(old).organizations.first.state,old);assert.equal(Object.hasOwn(old,'jobs'),false);
});
