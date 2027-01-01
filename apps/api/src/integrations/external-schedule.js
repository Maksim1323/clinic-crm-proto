'use strict';

const crypto=require('node:crypto');
const catalogData=require('../workflow/external-schedule-catalog.json');

const SCHEDULE_API_URL='https://dental-plan-api.onrender.com/api/external-schedule';
const MAX_RESPONSE_BYTES=1024*1024;
const MAX_DAYS=31;
const EXPECTED_DAYS=23;
const SCHEDULE_START='2026-12-08';
const MAX_VISITS=5000;
const SHIFT_START=480;
const SHIFT_END=1140;
const DATE_RE=/^\d{4}-\d{2}-\d{2}$/;
const STAFF_ID_RE=/^[a-z][a-z0-9_-]{0,31}$/i;
const VISIT_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CATALOG=catalogData.employees;
const EXPECTED_STAFF_IDS=Object.keys(CATALOG).sort();

class ExternalScheduleError extends Error{
  constructor(message,status=502,code='external_schedule_error',unknownOutcome=false){
    super(message);this.name='ExternalScheduleError';this.status=status;this.code=code;this.unknownOutcome=unknownOutcome===true;
  }
}
function isRecord(value){return !!value&&typeof value==='object'&&!Array.isArray(value);}
function isInteger(value){return Number.isSafeInteger(value);}
function validDate(value){
  if(typeof value!=='string'||!DATE_RE.test(value))return false;
  const date=new Date(value+'T00:00:00.000Z');
  return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value;
}
function failInput(message,status=400,code='invalid_external_schedule_input'){
  throw new ExternalScheduleError(message,status,code,false);
}
function failUpstream(message='Внешний сервис расписания вернул некорректные данные.',unknownOutcome=false){
  throw new ExternalScheduleError(message,502,'invalid_external_schedule_response',unknownOutcome);
}
function durationFor(employeeId,si,ui){
  const sub=CATALOG[employeeId]?.[si]?.subServices?.[ui];
  if(!sub)return null;
  const raw=Number.isSafeInteger(sub.durationMinutes)?sub.durationMinutes:30;
  return Math.ceil(raw/5)*5;
}
function validateWriteInput(input){
  const allowed=['date','employeeId','start','si','ui'];
  if(!isRecord(input)||Object.keys(input).length!==allowed.length||Object.keys(input).some(key=>!allowed.includes(key)))
    failInput('Ожидаются только date, employeeId, start, si и ui.');
  const {date,employeeId,start,si,ui}=input;
  if(!validDate(date)||typeof employeeId!=='string'||!STAFF_ID_RE.test(employeeId)||!isInteger(start)||!isInteger(si)||!isInteger(ui))
    failInput('Проверьте дату, сотрудника, услугу и время.');
  const duration=durationFor(employeeId,si,ui);
  if(duration===null)failInput('Выберите услугу из каталога выбранного сотрудника.',422,'invalid_external_schedule_service');
  const end=start+duration;
  if(start<SHIFT_START||start%5!==0||end>SHIFT_END)
    failInput('Приём должен быть между 08:00 и 19:00; начало выбирается с шагом 5 минут.',422,'invalid_external_schedule_time');
  return {date,employeeId,start,si,ui,end};
}
function validateVisitId(id){
  if(typeof id!=='string'||!VISIT_ID_RE.test(id))failInput('Некорректный ID записи.');
  return id;
}
function expectedDateAt(index){return new Date(Date.parse(SCHEDULE_START+'T00:00:00.000Z')+index*86400000).toISOString().slice(0,10);}
function parseSchedule(payload,{includePatient=false,unknownOutcome=false}={}){
  if(!isRecord(payload)||!Array.isArray(payload.days)||payload.days.length!==EXPECTED_DAYS||payload.days.length>MAX_DAYS)
    failUpstream(undefined,unknownOutcome);
  const dates=new Set(),visitIds=new Set();let totalVisits=0;
  const days=payload.days.map(day=>{
    if(!isRecord(day)||!validDate(day.date)||dates.has(day.date)||typeof day.closed!=='boolean'||!Array.isArray(day.staff)||day.staff.length>64)
      failUpstream(undefined,unknownOutcome);
    dates.add(day.date);
    const sunday=new Date(day.date+'T00:00:00.000Z').getUTCDay()===0;
    if(day.closed!==sunday||(day.closed&&day.staff.length!==0)||(!day.closed&&day.staff.length!==EXPECTED_STAFF_IDS.length))failUpstream(undefined,unknownOutcome);
    const staffIds=new Set();
    const staff=day.staff.map(shift=>{
      if(!isRecord(shift)||typeof shift.id!=='string'||!STAFF_ID_RE.test(shift.id)||staffIds.has(shift.id)||!CATALOG[shift.id]||!isRecord(shift.break)||!Array.isArray(shift.visits)||shift.visits.length>300)
        failUpstream(undefined,unknownOutcome);
      staffIds.add(shift.id);
      const pause=shift.break;
      if(!isInteger(pause.start)||!isInteger(pause.end)||(pause.start!==720&&pause.start!==780)||pause.end!==pause.start+60)
        failUpstream(undefined,unknownOutcome);
      totalVisits+=shift.visits.length;
      if(totalVisits>MAX_VISITS)failUpstream(undefined,unknownOutcome);
      const visits=shift.visits.map(visit=>{
        if(!isRecord(visit)||typeof visit.id!=='string'||!VISIT_ID_RE.test(visit.id)||visitIds.has(visit.id)||
          !isInteger(visit.start)||!isInteger(visit.end)||visit.start%5!==0||visit.end%5!==0||
          !isInteger(visit.si)||!isInteger(visit.ui)||typeof visit.patient!=='string'||!visit.patient.trim()||visit.patient.length>80||/[\x00-\x1f\x7f]/.test(visit.patient))
          failUpstream(undefined,unknownOutcome);
        const duration=durationFor(shift.id,visit.si,visit.ui);
        if(duration===null||visit.end-visit.start!==duration||visit.start<SHIFT_START||visit.end>SHIFT_END||visit.end<=visit.start)
          failUpstream(undefined,unknownOutcome);
        visitIds.add(visit.id);
        return {id:visit.id,start:visit.start,end:visit.end,si:visit.si,ui:visit.ui,...(includePatient?{patient:visit.patient}:{})};
      });
      const busy=[{start:pause.start,end:pause.end},...visits].sort((a,b)=>a.start-b.start||a.end-b.end);
      let cursor=SHIFT_START;
      for(const block of busy){if(block.start<cursor||block.end>SHIFT_END)failUpstream(undefined,unknownOutcome);cursor=block.end;}
      return {id:shift.id,break:{start:pause.start,end:pause.end},visits:visits.sort((a,b)=>a.start-b.start||a.end-b.end)};
    });
    return {date:day.date,closed:day.closed,staff};
  }).sort((a,b)=>a.date.localeCompare(b.date));
  if(days.some((day,index)=>day.date!==expectedDateAt(index)))failUpstream(undefined,unknownOutcome);
  return {days};
}
function catalogForClient(){
  return {employees:Object.entries(CATALOG).map(([id,services])=>({
    id,
    services:services.map((service,si)=>({
      si,name:service.name,
      subServices:service.subServices.map((sub,ui)=>({ui,name:sub.name,durationMinutes:Math.ceil((sub.durationMinutes??30)/5)*5}))
    }))
  }))};
}
function findShift(days,date,employeeId){
  const day=days.find(item=>item.date===date&&!item.closed);
  return day?.staff.find(item=>item.id===employeeId)||null;
}
function assertSlotFree(shift,input,skipId){
  if(!shift)failInput('Для выбранной даты сотрудник не принимает.',422,'external_schedule_shift_unavailable');
  const overlaps=block=>input.start<block.end&&input.end>block.start;
  if(overlaps(shift.break)||shift.visits.some(visit=>visit.id!==skipId&&overlaps(visit)))
    failInput('Время уже занято. Обновите расписание и выберите другое окно.',409,'external_schedule_conflict');
}
function findVisit(days,id){
  for(const day of days)for(const shift of day.staff){const visit=shift.visits.find(item=>item.id===id);if(visit)return {day,shift,visit};}
  return null;
}
function safeApiError(status,method){
  if(status===404&&['PUT','DELETE'].includes(method))return new ExternalScheduleError('Запись не найдена или расписание изменилось. Обновите его.',404,'external_schedule_not_found');
  if(status===404)return new ExternalScheduleError('Маршрут внешнего API не найден. Проверьте подключение и документацию.',502,'external_schedule_unavailable');
  if(status===409)return new ExternalScheduleError('Время уже занято. Обновите расписание и выберите другое окно.',409,'external_schedule_conflict');
  if(status===422)return new ExternalScheduleError('Внешний сервис отклонил поля записи. Проверьте дату, сотрудника, услугу и время.',422,'external_schedule_validation_failed');
  if(status===400)return new ExternalScheduleError('Внешний сервис отклонил запрос. Проверьте данные и обновите расписание.',400,'external_schedule_bad_request');
  const mutation=method!=='GET';
  return new ExternalScheduleError('Внешний сервис расписания недоступен.',502,'external_schedule_unavailable',mutation&&status>=500);
}
async function limitedText(response){
  const length=Number(response.headers?.get?.('content-length'));
  if(Number.isFinite(length)&&length>MAX_RESPONSE_BYTES)throw Error('response_too_large');
  if(response.body&&typeof response.body.getReader==='function'){
    const reader=response.body.getReader(),chunks=[];let size=0;
    try{
      for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_RESPONSE_BYTES){await reader.cancel().catch(()=>{});throw Error('response_too_large');}chunks.push(Buffer.from(value));}
      return Buffer.concat(chunks,size).toString('utf8');
    }finally{reader.releaseLock?.();}
  }
  const text=await response.text();if(Buffer.byteLength(text,'utf8')>MAX_RESPONSE_BYTES)throw Error('response_too_large');return text;
}
function createExternalScheduleClient({fetch:callFetch=global.fetch,timeoutMs=8000}={}){
  if(typeof callFetch!=='function')throw Error('external_schedule_fetch_required');
  async function request(method,id,payload){
    const mutation=method!=='GET';
    const url=id?`${SCHEDULE_API_URL}/${encodeURIComponent(validateVisitId(id))}`:SCHEDULE_API_URL;
    let response;
    try{
      response=await callFetch(url,{
        method,redirect:'error',signal:AbortSignal.timeout(timeoutMs),
        headers:{Accept:'application/json','Cache-Control':'no-cache',...(payload?{'Content-Type':'application/json'}:{})},
        ...(payload?{body:JSON.stringify(payload)}:{})
      });
    }catch(_){throw new ExternalScheduleError(mutation?'Ответ внешнего API не получен. Обновите расписание перед повтором: изменение могло выполниться.':'Внешний сервис расписания недоступен.',mutation?502:502,mutation?'external_schedule_outcome_unknown':'external_schedule_unavailable',mutation);}
    if(!response.ok){try{await response.body?.cancel?.();}catch(_){}throw safeApiError(response.status,method);}
    let text;
    try{text=await limitedText(response);}catch(_){throw new ExternalScheduleError(mutation?'Не удалось подтвердить ответ API. Обновите расписание перед повтором.':'Внешний сервис вернул слишком большой ответ.',502,mutation?'external_schedule_outcome_unknown':'invalid_external_schedule_response',mutation);}
    let data;
    try{data=JSON.parse(text);}catch(_){throw new ExternalScheduleError(mutation?'API не вернул подтверждение результата. Обновите расписание перед повтором.':'Внешний сервис вернул некорректный ответ.',502,mutation?'external_schedule_outcome_unknown':'invalid_external_schedule_response',mutation);}
    return data;
  }
  async function getRawSchedule(){return request('GET');}
  async function getSchedule(){return parseSchedule(await getRawSchedule());}
  async function createVisit(value){
    const input=validateWriteInput(value),current=parseSchedule(await getRawSchedule(),{includePatient:true});
    assertSlotFree(findShift(current.days,input.date,input.employeeId),input,null);
    const patient='DEMO-'+crypto.randomBytes(12).toString('hex');
    const result=await request('POST',null,{date:input.date,employeeId:input.employeeId,patient,start:input.start,si:input.si,ui:input.ui});
    const schedule=parseSchedule(result,{unknownOutcome:true});
    if(typeof result.id!=='string'||!VISIT_ID_RE.test(result.id)||!findVisit(schedule.days,result.id))failUpstream('API не подтвердил созданную запись. Обновите расписание перед повтором.',true);
    return {days:schedule.days,id:result.id};
  }
  async function updateVisit(id,value){
    validateVisitId(id);
    const input=validateWriteInput(value),current=parseSchedule(await getRawSchedule(),{includePatient:true});
    const existing=findVisit(current.days,id);
    if(!existing)throw new ExternalScheduleError('Запись не найдена или расписание изменилось. Обновите его.',404,'external_schedule_not_found');
    assertSlotFree(findShift(current.days,input.date,input.employeeId),input,id);
    const result=await request('PUT',id,{date:input.date,employeeId:input.employeeId,patient:existing.visit.patient,start:input.start,si:input.si,ui:input.ui});
    const schedule=parseSchedule(result,{unknownOutcome:true});
    if(result.id!==id||!findVisit(schedule.days,id))failUpstream('API не подтвердил изменение записи. Обновите расписание перед повтором.',true);
    return {days:schedule.days,id};
  }
  async function deleteVisit(id){
    validateVisitId(id);
    const result=await request('DELETE',id);
    const schedule=parseSchedule(result,{unknownOutcome:true});
    if(findVisit(schedule.days,id))failUpstream('API не подтвердил удаление. Обновите расписание перед повтором.',true);
    return schedule;
  }
  return {getSchedule,getCatalog:catalogForClient,createVisit,updateVisit,deleteVisit};
}
module.exports={SCHEDULE_API_URL,MAX_RESPONSE_BYTES,ExternalScheduleError,createExternalScheduleClient,parseSchedule,validateWriteInput,catalogForClient};
