'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const scheduleApi=require('../apps/api/src/integrations/external-schedule');

const BASE=scheduleApi.SCHEDULE_API_URL;
const input=(overrides={})=>({date:'2026-12-08',employeeId:'e01',start:540,si:0,ui:0,...overrides});
function fixture(){
 const catalog=scheduleApi.catalogForClient(),days=Array.from({length:23},(_,index)=>{
  const date=new Date(Date.UTC(2026,11,8+index)).toISOString().slice(0,10),closed=new Date(date+'T00:00:00.000Z').getUTCDay()===0;
  return {date,closed,staff:closed?[]:catalog.employees.map((employee,staffIndex)=>({id:employee.id,break:{start:staffIndex%2?780:720,end:(staffIndex%2?780:720)+60},visits:[]}))};
 });
 days[0].staff[0].visits.push({id:'visit-demo-1',start:480,end:505,si:0,ui:0,patient:'P-DEMO-KEEP'});
 return {days};
}
const jsonResponse=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
function fakeScheduleFetch(seed=fixture()){
 let state=structuredClone(seed),nextId=1;const calls=[];
 const fetch=async(url,options={})=>{
  const target=new URL(url);assert.equal(target.origin,'https://dental-plan-api.onrender.com');assert.equal(options.redirect,'error');
  const method=options.method||'GET';calls.push({method,url:target.href,body:options.body?JSON.parse(options.body):null,headers:options.headers});
  const path=target.pathname.replace('/api/external-schedule','').replace(/^\//,'');
  if(method==='GET'&&!path)return jsonResponse(state);
  if(method==='POST'&&!path){
   const body=JSON.parse(options.body);const catalog=scheduleApi.catalogForClient().employees.find(employee=>employee.id===body.employeeId),sub=catalog?.services[body.si]?.subServices[body.ui];if(!sub)return jsonResponse({error:'bad service'},422);
   const id='demo-created-'+nextId++,day=state.days.find(item=>item.date===body.date),shift=day?.staff.find(item=>item.id===body.employeeId);if(!shift)return jsonResponse({error:'missing shift'},422);
   shift.visits.push({id,patient:body.patient,start:body.start,end:body.start+sub.durationMinutes,si:body.si,ui:body.ui});return jsonResponse({days:state.days,id},201);
  }
  if(path){
   const id=decodeURIComponent(path);let found=null;
   for(const day of state.days)for(const shift of day.staff){const visit=shift.visits.find(item=>item.id===id);if(visit)found={day,shift,visit};}
   if(!found)return jsonResponse({error:'not found'},404);
   if(method==='PUT'){
    const body=JSON.parse(options.body),catalog=scheduleApi.catalogForClient().employees.find(employee=>employee.id===body.employeeId),sub=catalog?.services[body.si]?.subServices[body.ui];if(!sub)return jsonResponse({error:'bad service'},422);
    found.shift.visits=found.shift.visits.filter(item=>item.id!==id);const day=state.days.find(item=>item.date===body.date),shift=day?.staff.find(item=>item.id===body.employeeId);if(!shift)return jsonResponse({error:'missing shift'},422);
    shift.visits.push({id,patient:body.patient,start:body.start,end:body.start+sub.durationMinutes,si:body.si,ui:body.ui});return jsonResponse({days:state.days,id});
   }
   if(method==='DELETE'){found.shift.visits=found.shift.visits.filter(item=>item.id!==id);return jsonResponse({days:state.days});}
  }
  return jsonResponse({error:'not found'},404);
 };
 return {fetch,calls,get state(){return state;}};
}

test('расписание проверяется по каталогу, а псевдонимы пациентов не выходят из серверного адаптера',()=>{
 const raw=fixture(),parsed=scheduleApi.parseSchedule(raw);
 assert.equal(parsed.days.length,23);assert.deepEqual(parsed.days[0].staff[0].visits[0],{id:'visit-demo-1',start:480,end:505,si:0,ui:0});
 assert.equal(JSON.stringify(parsed).includes('P-DEMO-KEEP'),false);assert.equal(parsed.days.filter(day=>day.closed).length,3);
 const catalog=scheduleApi.catalogForClient();assert.equal(catalog.employees.length,17);assert.equal(catalog.employees[0].id,'e01');assert.equal(catalog.employees[0].services[0].subServices[0].durationMinutes,25);assert.equal('name' in catalog.employees[0],false);
 const invalid=structuredClone(raw);invalid.days[0].staff[0].visits[0].end=510;
 assert.throws(()=>scheduleApi.parseSchedule(invalid),e=>e instanceof scheduleApi.ExternalScheduleError&&e.status===502);
});

test('создание, перенос и удаление используют задокументированный API и не отправляют CRM-данные пациента',async()=>{
 const fake=fakeScheduleFetch(),client=scheduleApi.createExternalScheduleClient({fetch:fake.fetch});
 const loaded=await client.getSchedule();assert.equal(JSON.stringify(loaded).includes('P-DEMO-KEEP'),false);
 const created=await client.createVisit(input());assert.match(created.id,/^demo-created-/);assert.equal(JSON.stringify(created).includes('DEMO-'),false);assert.equal(JSON.stringify(created).includes('P-DEMO-KEEP'),false,'patient не должен выходить в ответе CRM');
 const post=fake.calls.find(call=>call.method==='POST');assert.equal(post.url,BASE);assert.equal(post.body.patient===undefined,false);assert.match(post.body.patient,/^DEMO-[a-f0-9]{24}$/);assert.equal(post.body.name,undefined);assert.equal(post.body.phone,undefined);assert.equal(Object.keys(post.body).sort().join(','),'date,employeeId,patient,si,start,ui');
 await client.updateVisit('visit-demo-1',input({start:600}));const put=fake.calls.find(call=>call.method==='PUT');assert.equal(put.url,BASE+'/visit-demo-1');assert.equal(put.body.patient,'P-DEMO-KEEP','PUT сохраняет прежний анонимный идентификатор, не получая его из браузера');assert.equal(put.body.start,600);
 const deleted=await client.deleteVisit(created.id);assert.equal(deleted.days[0].staff[0].visits.some(visit=>visit.id===created.id),false);assert.equal(fake.calls.at(-1).method,'DELETE');
 assert(fake.calls.every(call=>call.headers?.Authorization===undefined&&call.headers?.authorization===undefined),'внешний API не получает токен CRM');
});

test('локальная проверка занятости и схемы блокирует ошибочную запись до POST',async()=>{
 const fake=fakeScheduleFetch(),client=scheduleApi.createExternalScheduleClient({fetch:fake.fetch});
 await assert.rejects(client.createVisit(input({start:490})),e=>e.status===409&&e.code==='external_schedule_conflict');
 assert.equal(fake.calls.some(call=>call.method==='POST'),false);
 await assert.rejects(client.createVisit({...input(),patient:'real patient'}),e=>e.status===400);
 assert.equal(fake.calls.some(call=>call.method==='POST'),false);
 await assert.rejects(client.createVisit(input({si:99})),e=>e.status===422&&e.code==='invalid_external_schedule_service');
 assert.equal(fake.calls.some(call=>call.method==='POST'),false);
});

test('неопределённый сетевой исход мутации помечается для обязательной сверки перед повтором',async()=>{
 let postAttempted=false;const fake=async(url,options={})=>{
  if((options.method||'GET')==='GET')return jsonResponse(fixture());
  postAttempted=true;throw Error('connection lost after send');
 };
 const client=scheduleApi.createExternalScheduleClient({fetch:fake});
 await assert.rejects(client.createVisit(input()),e=>e instanceof scheduleApi.ExternalScheduleError&&e.unknownOutcome===true&&e.status===502);
 assert.equal(postAttempted,true);
});

test('ID записи не может менять путь внешнего API',async()=>{
 const fake=fakeScheduleFetch(),client=scheduleApi.createExternalScheduleClient({fetch:fake.fetch});
 await assert.rejects(client.deleteVisit('../other/path'),e=>e.status===400);
 assert.equal(fake.calls.length,0);
});
