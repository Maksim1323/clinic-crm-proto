'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./test-server.cjs');
const scheduleApi=require('../src/integrations/external-schedule');

const initialSchedule=()=>{
 const catalog=scheduleApi.catalogForClient(),days=Array.from({length:23},(_,index)=>{
  const date=new Date(Date.UTC(2026,11,8+index)).toISOString().slice(0,10),closed=new Date(date+'T00:00:00.000Z').getUTCDay()===0;
  return {date,closed,staff:closed?[]:catalog.employees.map((employee,staffIndex)=>({id:employee.id,break:{start:staffIndex%2?780:720,end:(staffIndex%2?780:720)+60},visits:[]}))};
 });
 days[0].staff[0].visits.push({id:'visit-demo-1',start:480,end:505,si:0,ui:0,patient:'P-DEMO-KEEP'});return {days};
};
const jsonResponse=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
function externalApi(){
 let state=initialSchedule(),counter=1;const calls=[];
 return {calls,fetch:async(url,options={})=>{
  const target=new URL(url),method=options.method||'GET';calls.push({method,url:target.href,body:options.body?JSON.parse(options.body):null});
  const path=target.pathname.replace('/api/external-schedule','').replace(/^\//,'');
  if(method==='GET'&&!path)return jsonResponse(state);
  if(method==='POST'&&!path){
   const data=JSON.parse(options.body),staff=state.days.find(day=>day.date===data.date)?.staff.find(item=>item.id===data.employeeId),sub=scheduleApi.catalogForClient().employees.find(item=>item.id===data.employeeId)?.services[data.si]?.subServices[data.ui];if(!staff||!sub)return jsonResponse({error:'bad input'},422);
   const id='created-'+counter++;staff.visits.push({id,patient:data.patient,start:data.start,end:data.start+sub.durationMinutes,si:data.si,ui:data.ui});return jsonResponse({days:state.days,id},201);
  }
  if(path){const id=decodeURIComponent(path);let found=null;for(const day of state.days)for(const shift of day.staff){const visit=shift.visits.find(item=>item.id===id);if(visit)found={day,shift,visit};}
   if(!found)return jsonResponse({error:'missing'},404);
   if(method==='PUT'){
    const data=JSON.parse(options.body),staff=state.days.find(day=>day.date===data.date)?.staff.find(item=>item.id===data.employeeId),sub=scheduleApi.catalogForClient().employees.find(item=>item.id===data.employeeId)?.services[data.si]?.subServices[data.ui];if(!staff||!sub)return jsonResponse({error:'bad input'},422);
    found.shift.visits=found.shift.visits.filter(item=>item.id!==id);staff.visits.push({id,patient:data.patient,start:data.start,end:data.start+sub.durationMinutes,si:data.si,ui:data.ui});return jsonResponse({days:state.days,id});
   }
   if(method==='DELETE'){found.shift.visits=found.shift.visits.filter(item=>item.id!==id);return jsonResponse({days:state.days});}
  }
  return jsonResponse({error:'not found'},404);
 }};
}

test('внешнее расписание доступно только авторизованным; CRUD ограничен управляющим и не принимает пациентские поля',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-external-schedule-api-')),key='setup-token-at-least-24-characters',hook='webhook-secret-at-least-24-characters',upstream=externalApi();
 const app=createServer({env:{ADMIN_TOKEN:key,TELEGRAM_WEBHOOK_SECRET:hook,AI_AUTO_REPLY:'false'},dataFile:path.join(dir,'state.json'),fetch:async()=>{throw Error('unexpected application fetch');},externalScheduleDependencies:{fetch:upstream.fetch}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 async function req(url,method='GET',data,token){const response=await fetch(root+url,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:response.status,data:await response.json()};}
 const boot=await req('/api/auth/bootstrap','POST',{login:'manager',name:'Управляющий',password:'Strongpass123456',setupToken:key});assert.equal(boot.status,200);const manager=boot.data.token;
 const madeAdmin=await req('/api/manage/staff','POST',{login:'admin',name:'Администратор',password:'Strongpass123456',role:'administrator'},manager);assert.equal(madeAdmin.status,200);
 const madeCurator=await req('/api/manage/staff','POST',{login:'curator',name:'Куратор',password:'Strongpass123456',role:'curator'},manager);assert.equal(madeCurator.status,200);
 const admin=(await req('/api/auth/login','POST',{login:'admin',password:'Strongpass123456'})).data.token,curator=(await req('/api/auth/login','POST',{login:'curator',password:'Strongpass123456'})).data.token;
 assert.equal((await req('/api/external-schedule')).status,401);assert.equal(upstream.calls.length,0,'unauthenticated request must not reach the external API');
 for(const token of [manager,admin,curator]){const loaded=await req('/api/external-schedule','GET',null,token);assert.equal(loaded.status,200);assert.equal(loaded.data.days.length,23);assert.equal(JSON.stringify(loaded.data).includes('P-DEMO-KEEP'),false,'patient values are redacted before reaching the browser');}
 const catalog=await req('/api/external-schedule/catalog','GET',null,curator);assert.equal(catalog.status,200);assert.equal(catalog.data.employees[0].id,'e01');assert.equal(catalog.data.employees[0].name,undefined);
 const payload={date:'2026-12-08',employeeId:'e01',start:540,si:0,ui:0};
 assert.equal((await req('/api/manage/external-schedule','POST',payload)).status,401);
 assert.equal((await req('/api/manage/external-schedule','POST',payload,admin)).status,403);
 assert.equal((await req('/api/manage/external-schedule','POST',payload,curator)).status,403);
 assert.equal((await req('/api/manage/external-schedule','POST',{...payload,patient:'CRM full name'},manager)).status,400,'browser cannot provide patient name or code');
 assert.equal(upstream.calls.some(call=>call.method==='POST'),false,'rejected requests do not mutate the upstream API');
 const created=await req('/api/manage/external-schedule','POST',payload,manager);assert.equal(created.status,201);assert.match(created.data.id,/^created-/);assert.equal(created.data.auditRecorded,true);assert.equal(JSON.stringify(created.data).includes('DEMO-'),false);assert.equal(JSON.stringify(created.data).includes('P-DEMO-KEEP'),false);
 const post=upstream.calls.find(call=>call.method==='POST');assert.match(post.body.patient,/^DEMO-[a-f0-9]{24}$/);assert.equal(post.body.name,undefined);assert.equal(post.body.phone,undefined);
 assert.equal((await req('/api/manage/external-schedule/visit-demo-1','PUT',{...payload,patient:'CRM name'},manager)).status,400);
 const moved=await req('/api/manage/external-schedule/visit-demo-1','PUT',{...payload,start:600},manager);assert.equal(moved.status,200);assert.equal(moved.data.auditRecorded,true);assert.equal(upstream.calls.find(call=>call.method==='PUT').body.patient,'P-DEMO-KEEP','server preserves existing synthetic code without exposing it to the browser');
 assert.equal((await req('/api/manage/external-schedule/visit-demo-1','DELETE',{patient:'CRM name'},manager)).status,400);
 const removed=await req('/api/manage/external-schedule/'+encodeURIComponent(created.data.id),'DELETE',undefined,manager);assert.equal(removed.status,200);assert.equal(removed.data.auditRecorded,true);
 const audit=await req('/api/manage/audit','GET',null,manager);assert(audit.data.items.some(item=>item.action==='external_demo_schedule_visit_created'));assert(audit.data.items.some(item=>item.action==='external_demo_schedule_visit_updated'));assert(audit.data.items.some(item=>item.action==='external_demo_schedule_visit_deleted'));
});
