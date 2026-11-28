'use strict';
// The prototype uses the same serialised state transaction as Telegram. No
// external requests are made within transactions. Role checks apply server-side.
const crypto=require('node:crypto');
const identity=require('./identity');
const patientSearch=require('./patient-search');
const FIELDS=['name','phone','age','gender','channelIcon','channelLabel','timeLabel','admin','doctor','preview','createdAt','plan','note'];
const visibilityFields=['name','phone','age','gender','channel','admin','doctor','stage','bonuses','nps','nospam','inclinic','plan','note'];
const safeId=/^(?:p|t)_[a-f0-9]{32}$/;
const refId=/^(?:p_[a-f0-9]{32}|tg_-?\d{1,20})$/;
const ok=data=>({status:200,data}),bad=(status,error)=>({status,data:{error}});
function ensure(s){s.manualPatients||={};s.manualTasks||={};s.manualEmployees||={};return s;}
function employeeFor(s,name){const value=String(name||'').trim();if(!value||value==='—')return '';const key=value.normalize('NFKC').toLocaleLowerCase('ru-RU');const existing=Object.values(s.manualEmployees).find(e=>e.name.normalize('NFKC').toLocaleLowerCase('ru-RU')===key);if(existing)return existing.id;const id='e_'+crypto.randomUUID().replaceAll('-','');s.manualEmployees[id]={id,name:value};return id;}
function idFromLegacy(scope,kind,id){return (kind==='patient'?'p_':'t_')+crypto.createHash('sha256').update(JSON.stringify([scope,kind,id])).digest('hex').slice(0,32);}
function patientInput(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const p={};for(const key of FIELDS){const value=raw[key];if(value!=null&&typeof value!=='string')return null;if(typeof value==='string'&&value.length>(key==='note'?5000:300))return null;p[key]=value??'';}
  if(!p.name.trim()||!p.phone.trim())return null;
  p.emoji=typeof raw.emoji==='string'&&raw.emoji.length<=20?raw.emoji:'👤';
  p.stageNum=Number(raw.stageNum);if(!Number.isInteger(p.stageNum)||p.stageNum<1||p.stageNum>5)return null;p.stageTotal=5;
  p.bonuses=Number(raw.bonuses||0);if(!Number.isFinite(p.bonuses)||p.bonuses<0)return null;
  p.nps=raw.nps==null||raw.nps===''?null:Number(raw.nps);if(p.nps!==null&&(!Number.isInteger(p.nps)||p.nps<1||p.nps>10))return null;
  p.unread=Number.isSafeInteger(raw.unread)&&raw.unread>=0?raw.unread:0;p.noSpam=!!raw.noSpam;p.statusInClinic=!!raw.statusInClinic;
  p.visibility={};if(raw.visibility&&typeof raw.visibility==='object'&&!Array.isArray(raw.visibility))for(const k of visibilityFields){if(typeof raw.visibility[k]==='boolean')p.visibility[k]=raw.visibility[k];}
  if(!Array.isArray(raw.history)||raw.history.length>500)return null;
  p.history=[];for(const h of raw.history){if(!h||typeof h!=='object')return null;const e={};for(const k of ['type','icon','title','date','body']){if(h[k]!=null&&typeof h[k]!=='string')return null;if((h[k]||'').length>(k==='body'?12000:300))return null;e[k]=h[k]||'';}p.history.push(e);}
  return p;
}
function taskInput(raw,s){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const title=typeof raw.title==='string'?raw.title.trim():'';if(!title||title.length>160)return null;
  const assignee=typeof raw.assignee==='string'?raw.assignee.trim():'';if(assignee.length>100)return null;
  const patientId=typeof raw.patientId==='string'?raw.patientId:'';if(patientId&&(!refId.test(patientId)||(patientId.startsWith('p_')?!s.manualPatients[patientId]:!s.conversations[patientId.slice(3)])))return null;
  let dueAt=raw.dueAt||null;if(dueAt!==null&&(typeof dueAt!=='string'||dueAt.length>40||!Number.isFinite(Date.parse(dueAt))||!/(?:Z|[+-]\d\d:\d\d)$/.test(dueAt)))return null;
  if(dueAt)dueAt=new Date(dueAt).toISOString();
  const due=typeof raw.due==='string'?raw.due:'без срока';const source=typeof raw.source==='string'?raw.source:'Вручную';if(due.length>150||source.length>150)return null;
  return {title,assignee:assignee||'—',patientId,dueAt,due,overdue:!!raw.overdue,done:!!raw.done,source};
}
function patientName(s,id){if(!id)return '—';if(id.startsWith('tg_')){const c=s.conversations[id.slice(3)];return c?.patient?.name||c?.name||'Telegram';}return s.manualPatients[id]?.name||'—';}
function publicRecord(record,actor){const {legacyRecord,...visible}=record;if(actor?.role==='administrator'){delete visible.plan;delete visible.bonuses;}return visible;}
function list(s,actor){ensure(s);return {patients:Object.values(s.manualPatients).map(p=>publicRecord(p,actor)),tasks:Object.values(s.manualTasks).map(t=>({...publicRecord(t,actor),patient:patientName(s,t.patientId)})),employees:Object.values(s.manualEmployees),staff:Object.values(s.staffUsers||{}).filter(u=>u.active).map(u=>({id:u.id,name:u.name,role:u.role,active:true}))};}
function save(s,kind,id,data,actor){
  ensure(s);if(!safeId.test(id)||(kind==='patient'&&!id.startsWith('p_'))||(kind==='task'&&!id.startsWith('t_')))return bad(400,'Неверный идентификатор');
  if(!data||typeof data!=='object'||Array.isArray(data))return bad(400,'Некорректный запрос');
  const collection=kind==='patient'?s.manualPatients:s.manualTasks,old=collection[id],expected=data.expectedVersion;
  if(old ? !Number.isSafeInteger(expected)||expected!==old.version : expected!==null)return bad(409,'Запись изменилась или уже существует. Скопируйте несохранённый текст, откройте её заново и повторите.');
  if(kind==='patient'&&!old&&s.manualDeletedPatients?.[id])return bad(409,'Карточка была удалена. Создайте новую карточку.');
  if(!data.record||typeof data.record!=='object'||Array.isArray(data.record))return bad(400,'Проверьте данные.');
  let record=data.record;
  if(kind==='patient'&&actor?.role==='administrator'){
    if(Object.hasOwn(record,'plan')||Object.hasOwn(record,'bonuses'))return bad(403,'Нет прав на поля плана и финансов.');
    record={...record,plan:old?.plan||'',bonuses:old?.bonuses||0,visibility:{...(record.visibility||{}),...(old?.visibility?.plan===undefined?{}:{plan:old.visibility.plan}),...(old?.visibility?.bonuses===undefined?{}:{bonuses:old.visibility.bonuses})}};
  }
  const assignment=record.assigneeUserId??old?.assigneeUserId??'';
  if(typeof assignment!=='string'||(assignment&&(!identity.VALID_ID.test(assignment)||!s.staffUsers?.[assignment]?.active&&old?.assigneeUserId!==assignment)))return bad(400,'Выберите активного сотрудника.');
  const next=kind==='patient'?patientInput(record):taskInput(record,s);if(!next)return bad(400,'Проверьте поля, длину текста и связь с пациентом.');
  if(kind==='patient'&&(!old||patientSearch.phoneKey(next.phone)!==patientSearch.phoneKey(old.phone))){
    const matches=patientSearch.duplicates(s,next.phone,id);if(matches.length&&!patientSearch.acknowledged(matches,data.acknowledgedDuplicates))return {status:409,data:{error:'Найдены карточки с таким телефоном. Проверьте совпадения перед сохранением.',code:'possible_duplicate',matches}};
  }
  next.assigneeUserId=assignment;if(assignment)next[kind==='task'?'assignee':'admin']=s.staffUsers[assignment].name;next.id=id;next.version=old?old.version+1:1;if(kind==='task')next.employeeId=employeeFor(s,next.assignee);if(old?.legacyRecord)next.legacyRecord=old.legacyRecord;collection[id]=next;
  if(kind==='patient'&&data.createStageTask===true&&old&&old.stageNum!==next.stageNum){
    const taskId='t_'+crypto.randomUUID().replaceAll('-','');s.manualTasks[taskId]={id:taskId,version:1,title:'Проверить этап: '+({1:'Первичный приём',2:'Продажа плана лечения',3:'Лечение',4:'Профосмотр',5:'Потенциальный клиент'}[next.stageNum]),patientId:id,assignee:next.admin||'—',dueAt:null,due:'без срока',overdue:false,done:false,source:'Смена этапа',assigneeUserId:next.assigneeUserId||'',employeeId:employeeFor(s,next.admin)};
    if(actor)identity.audit(s,actor,'automatic_stage_task_created','task',taskId);
  }
  if(actor)identity.audit(s,actor,old?'record_updated':'record_created',kind,id);
  return ok({record:kind==='task'?{...publicRecord(next,actor),patient:patientName(s,next.patientId)}:publicRecord(next,actor)});
}
function deletionPreview(s,id){
  ensure(s);if(!/^p_[a-f0-9]{32}$/.test(id))return bad(400,'Неверный идентификатор карточки.');
  const patient=s.manualPatients[id];if(!patient)return bad(404,'Карточка не найдена.');
  const tasks=Object.values(s.manualTasks).filter(t=>t.patientId===id).map(t=>[t.id,t.version]).sort((a,b)=>a[0].localeCompare(b[0]));
  const tasksDigest=crypto.createHash('sha256').update(JSON.stringify(tasks)).digest('hex');
  return ok({id,name:patient.name,phone:patient.phone,version:patient.version,taskCount:tasks.length,tasksDigest});
}
function deletePatient(s,id,data,actor){
  if(!data||data.confirm!==true||!Number.isSafeInteger(data.expectedVersion)||typeof data.tasksDigest!=='string'||!/^[a-f0-9]{64}$/.test(data.tasksDigest))return bad(400,'Подтвердите удаление карточки.');
  const preview=deletionPreview(s,id);if(preview.status!==200)return preview;
  if(preview.data.version!==data.expectedVersion||preview.data.tasksDigest!==data.tasksDigest)return bad(409,'Карточка или связанные задачи изменились. Откройте подтверждение заново.');
  for(const task of Object.values(s.manualTasks))if(task.patientId===id){task.patientId='';task.version=(Number.isSafeInteger(task.version)?task.version:0)+1;identity.audit(s,actor,'task_detached_after_patient_delete','task',task.id);}
  delete s.manualPatients[id];s.manualDeletedPatients||={};s.manualDeletedPatients[id]={at:new Date().toISOString()};identity.audit(s,actor,'patient_deleted','patient',id);
  return ok({deleted:true,detachedTasks:preview.data.taskCount});
}
function importOne(s,data,actor){
  if(actor?.role==='administrator')return bad(403,'Импорт старых карточек и задач доступен куратору или управляющему.');
  ensure(s);if(!data||!['patient','task'].includes(data.kind)||typeof data.scope!=='string'||!/^[a-f0-9]{32}$/.test(data.scope)||typeof data.legacyId!=='string'||!data.legacyId||data.legacyId.length>200)return bad(400,'Некорректные данные импорта.');
  const id=idFromLegacy(data.scope,data.kind,data.legacyId),collection=data.kind==='patient'?s.manualPatients:s.manualTasks;
  if(collection[id])return ok({status:'exists',id});
  let record=data.record;
  if(data.kind==='task'&&record&&record.patientId){
    if(typeof record.patientId!=='string'||record.patientId.length>200)return bad(400,'Некорректная связь задачи.');
    const linked=idFromLegacy(data.scope,'patient',record.patientId);
    if(!s.manualPatients[linked])return bad(409,'Связанная старая карточка не импортирована; задача оставлена в браузере.');
    record={...record,patientId:linked};
  }
  const result=save(s,data.kind,id,{expectedVersion:null,record,acknowledgedDuplicates:data.acknowledgedDuplicates},actor);if(result.status!==200)return result;
  // Retain the original imported data, including any legacy fields not used by the current UI.
  collection[id].legacyRecord=data.record;
  return ok({status:'imported',id});
}
module.exports={list,save,importOne,deletionPreview,deletePatient};
