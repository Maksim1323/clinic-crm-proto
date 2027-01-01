'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./telegram-user-test-support.cjs');
test('Удаление сотрудника передаёт задачи по роли, сохраняет записи и журнал и отзывает доступ',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'staff-remove-')),key='setup-token-at-least-24-characters',app=createServer({env:{ADMIN_TOKEN:key},dataFile:path.join(dir,'state.json')});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true})});const base='http://127.0.0.1:'+app.address().port;
 async function req(url,method='GET',data,token){const r=await fetch(base+url,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return [r.status,await r.json()];}
 assert.equal((await req('/api/auth/bootstrap','POST',{login:'boss',name:'Управляющий',password:'1234567',setupToken:key}))[0],400);
 const [code,b]=await req('/api/auth/bootstrap','POST',{login:'boss',name:'Управляющий',password:'12345678',setupToken:key});assert.equal(code,200);const boss=b.token;
 async function create(login,name,role){const [status,result]=await req('/api/manage/staff','POST',{login,name,role,password:'12345678'},boss);assert.equal(status,200);return result.user;}
 const a=await create('admin1','Первый','administrator'),peer=await create('admin2','Второй','administrator'),cur=await create('curator','Куратор','curator');
 const [,login]=await req('/api/auth/login','POST',{login:'admin1',password:'12345678'}),tok=login.token;
 const patient='p_11111111111111111111111111111111',task='t_11111111111111111111111111111111',done='t_22222222222222222222222222222222';
 assert.equal((await req('/api/manual/patients/'+patient,'PUT',{expectedVersion:null,record:{name:'Тест',phone:'000',stageNum:1,history:[],assigneeUserId:a.id}},boss))[0],200);
 for(const [id,completed] of [[task,false],[done,true]])assert.equal((await req('/api/manual/tasks/'+id,'PUT',{expectedVersion:null,record:{title:id,patientId:patient,assigneeUserId:a.id,done:completed}},boss))[0],200);
 assert.equal((await req('/api/manage/staff/'+a.id,'DELETE',{confirmed:true},tok))[0],403);
 assert.equal((await req('/api/manage/staff/'+a.id,'DELETE',{},boss))[0],400);
 assert.equal((await req('/api/manage/staff/'+b.user.id,'DELETE',{confirmed:true},boss))[0],409);
 const [status,result]=await req('/api/manage/staff/'+a.id,'DELETE',{confirmed:true},boss);assert.equal(status,200);assert.equal(result.replacement.id,peer.id);assert.equal(result.tasksReassigned,2);
 assert.equal((await req('/api/auth/me','GET',null,tok))[0],401);assert.equal((await req('/api/auth/login','POST',{login:'admin1',password:'12345678'}))[0],401);
 let [,data]=await req('/api/manual','GET',null,boss);assert.equal(data.patients.length,1);assert.equal(data.patients[0].assigneeUserId,a.id);for(const t of data.tasks){assert.equal(t.assigneeUserId,peer.id);assert.equal(t.assignee,peer.name);assert.equal(t.version,2);assert.equal(t.patientId,patient);}assert.equal(data.tasks.find(t=>t.id===done).done,true);
 const p=data.patients[0];assert.equal((await req('/api/manual/patients/'+patient,'PUT',{record:{...p,phone:'001'},expectedVersion:p.version},boss))[0],200,'старую карточку с удалённым ответственным можно редактировать');
 const [,audit]=await req('/api/manage/audit','GET',null,boss);assert(audit.items.some(e=>e.action==='account_deleted'&&e.resourceId===a.id&&e.targetName===a.name));assert.equal(audit.items.filter(e=>e.action==='task_reassigned_deleted_staff'&&e.previousAssigneeId===a.id&&e.newAssigneeId===peer.id).length,2);
 const [status2,result2]=await req('/api/manage/staff/'+peer.id,'DELETE',{confirmed:true},boss);assert.equal(status2,200);assert.equal(result2.replacement.id,cur.id,'если коллеги той же роли нет, назначается ближайшая высшая роль');
 const [status3,result3]=await req('/api/manage/staff/'+cur.id,'DELETE',{confirmed:true},boss);assert.equal(status3,200);assert.equal(result3.replacement.id,b.user.id);
 [,data]=await req('/api/manual','GET',null,boss);assert(data.tasks.every(t=>t.assigneeUserId===b.user.id&&t.version===4));
 assert.equal((await req('/api/auth/password','POST',{currentPassword:'12345678',newPassword:'1234567'},boss))[0],400);
});
