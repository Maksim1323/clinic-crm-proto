'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const identity=require('../apps/api/src/workflow/identity'),boundary=require('../apps/api/src/storage/organization-boundary');

test('experimental boundary preserves legacy state and resolves sessions within one organization',async()=>{
 const secret=await identity.passwordHash('password-one');
 const old={updates:[7],conversations:{'42':{id:'42',messages:[{text:'clinic-one'}]}},sends:{},jobs:[],extra:{keep:[1,2]},manualPatients:{p1:{name:'one'}}};
 const first=identity.bootstrap(old,{login:'legacy',name:'First manager'},secret),oldCopy=structuredClone(old);
 const root=boundary.container(old);assert.ok(boundary.legacyUnchanged(root,oldCopy));
 const second=boundary.register(root,{organizationName:'Вторая клиника',login:'second',name:'Second manager',secret:await identity.passwordHash('password-two')});
 assert.ok(second.token);assert.ok(boundary.legacyUnchanged(root,oldCopy));
 const a=boundary.resolve(root,first.token),b=boundary.resolve(root,second.token);
 assert.equal(a.organizationId,'first');assert.equal(b.organizationId,second.organizationId);assert.equal(a.user.login,'legacy');assert.equal(b.user.login,'second');
 b.state.conversations['42']={id:'42',messages:[{text:'clinic-two'}]};b.state.manualPatients={p1:{name:'two'}};
 assert.equal(a.state.conversations['42'].messages[0].text,'clinic-one');assert.equal(b.state.conversations['42'].messages[0].text,'clinic-two');assert.equal(a.state.manualPatients.p1.name,'one');assert.equal(b.state.manualPatients.p1.name,'two');
 assert.equal(boundary.resolve(root,'fake'),null);
 identity.revoke(b.state,b.user.id);assert.equal(boundary.resolve(root,second.token),null);assert.ok(boundary.resolve(root,first.token));
});
test('registration rejects duplicate logins across organizations and invalid input without side effects',async()=>{
 const secret=await identity.passwordHash('password'),old={updates:[],conversations:{},sends:{},jobs:[]};identity.bootstrap(old,{login:'Taken',name:'Manager'},secret);
 const root=boundary.container(old),before=structuredClone(root);
 for(const data of [{organizationName:'Other',login:'TAKEN',name:'Someone',secret},{organizationName:' ',login:'ok',name:'Someone',secret},{organizationName:'Other',login:'ok',name:'Someone',secret:{salt:'x',hash:'x'}}])assert.ok(boundary.register(root,data).error);
 assert.deepEqual(root,before);
});
test('ambiguous and invalid sessions fail closed, including duplicate keys across tenants',async()=>{
 const secret=await identity.passwordHash('password'),old={updates:[],conversations:{},sends:{}};const first=identity.bootstrap(old,{login:'one',name:'one'},secret);const root=boundary.container(old),second=boundary.register(root,{organizationName:'Other',login:'two',name:'two',secret});
 const key=identity.hash(first.token);root.organizations[second.organizationId].state.staffSessions[key]=structuredClone(root.organizations.first.state.staffSessions[key]);
 assert.equal(boundary.resolve(root,first.token),null);delete root.organizations[second.organizationId].state.staffSessions[key];
 root.organizations.first.state.staffSessions[key].expiresAt=0;assert.equal(boundary.resolve(root,first.token),null);
 assert.throws(()=>boundary.resolve({version:1,organizations:{}},second.token),/invalid_organizations/);
});
