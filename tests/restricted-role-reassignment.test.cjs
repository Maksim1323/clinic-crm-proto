'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');const identity=require('../apps/api/src/workflow/identity');
test('restricted task reassignment never silently sends tasks to an inaccessible manager account',()=>{
 const manager='u_'+'1'.repeat(32),admin='u_'+'2'.repeat(32),operator='u_'+'3'.repeat(32),curator='u_'+'4'.repeat(32),task='t_'+'a'.repeat(32);const user=(id,role)=>({id,role,name:role,active:true});const s={staffUsers:{[manager]:user(manager,'manager'),[admin]:user(admin,'administrator'),[operator]:user(operator,'operator')},manualTasks:{[task]:{id:task,assigneeUserId:admin,version:1,done:false}}};
 assert.equal(identity.setupRoles(s,s.staffUsers[manager],admin,{role:'manager'},{restrictManagerTasks:true}).status,409);assert.equal(s.staffUsers[admin].role,'administrator');assert.equal(identity.removeStaff(s,s.staffUsers[manager],admin,true,{restrictManagerTasks:true}).status,409);assert.equal(s.manualTasks[task].assigneeUserId,admin);assert(s.staffUsers[admin]);
 s.staffUsers[curator]=user(curator,'curator');const r=identity.removeStaff(s,s.staffUsers[manager],admin,true,{restrictManagerTasks:true});assert.equal(r.status,200);assert.equal(s.manualTasks[task].assigneeUserId,curator);assert.notEqual(s.manualTasks[task].assigneeUserId,manager);assert.equal(s.manualTasks[task].version,2);
});
