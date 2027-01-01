/* Public demo schedule integration. Patient records from CRM are never sent. */
(() => {
 'use strict';
 const el=id=>document.getElementById(id);
 const modal=el('external-schedule-modal');
 if(!modal)return;
 const ids={date:'external-schedule-date',staff:'external-schedule-staff',day:'external-schedule-day',visits:'external-schedule-visits',gaps:'external-schedule-gaps',feedback:'external-schedule-feedback',editor:'external-schedule-editor',editorInfo:'external-schedule-editor-info',editDate:'external-schedule-edit-date',editStaff:'external-schedule-edit-staff',service:'external-schedule-service',start:'external-schedule-start',preview:'external-schedule-preview',save:'external-schedule-save',refresh:'external-schedule-refresh',newButton:'external-schedule-new'};
 let days=[],employees=[],employeesById=new Map(),sequence=0,editing=null,busy=false;
 const get=id=>el(ids[id]);
 const canView=()=>['administrator','curator','manager'].includes(window.crmUser?.role);
 const canManage=()=>window.crmUser?.role==='manager';
 const fmt=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
 const parseTime=value=>{if(typeof value!=='string'||!/^\d{2}:\d{2}$/.test(value))return null;const [h,m]=value.split(':').map(Number);if(h>23||m>59)return null;return h*60+m;};
 const dateLabel=value=>{const [y,m,d]=String(value).split('-');return `${d}.${m}.${y}`;};
 const selectedDay=(date=get('date')?.value)=>days.find(day=>day.date===date)||null;
 function serviceFor(employeeId,si,ui){const service=employeesById.get(employeeId)?.services?.[si],sub=service?.subServices?.[ui];return service&&sub?{service,sub}:null;}
 function serviceLabel(employeeId,si,ui){const found=serviceFor(employeeId,si,ui);return found?`${found.service.name} — ${found.sub.name} (${found.sub.durationMinutes} мин.)`:`Код услуги ${si}/${ui}`;}
 function setFeedback(message,kind='info'){
  const box=get('feedback');box.textContent=message;box.dataset.kind=kind;
  box.style.color=kind==='error'?'#be123c':kind==='warning'?'#92400e':'#475569';
 }
 function addOption(select,label,value,disabled=false){const option=document.createElement('option');option.textContent=label;option.value=value;if(disabled)option.disabled=true;select.append(option);}
 function fillDates(select,preferred){
  select.replaceChildren();
  for(const day of days)addOption(select,`${dateLabel(day.date)}${day.closed?' · закрыто':''}`,day.date,day.closed);
  const available=days.filter(day=>!day.closed);
  const wanted=available.some(day=>day.date===preferred)?preferred:available[0]?.date||'';
  select.value=wanted;
 }
 function fillStaff(select,date,preferred){
  select.replaceChildren();const day=selectedDay(date),staff=day&&!day.closed?day.staff:[];
  if(!staff.length){addOption(select,day?.closed?'В этот день клиника закрыта':'Нет смен в расписании','',true);select.disabled=true;return;}
  select.disabled=false;for(const item of staff)addOption(select,`Сотрудник ${item.id}`,item.id);
  select.value=staff.some(item=>item.id===preferred)?preferred:staff[0].id;
 }
 function currentShift(date=get('date')?.value,staffId=get('staff')?.value){return selectedDay(date)?.staff.find(item=>item.id===staffId)||null;}
 function firstFreeStart(shift,duration,skipId=''){
  if(!shift||!Number.isInteger(duration))return null;
  const busyBlocks=[shift.break,...shift.visits.filter(visit=>visit.id!==skipId)].slice().sort((a,b)=>a.start-b.start);
  let cursor=480;
  for(const block of busyBlocks){if(block.start-cursor>=duration)return cursor;cursor=Math.max(cursor,block.end);}
  return 1140-cursor>=duration?cursor:null;
 }
 function renderFilters(preferredDate,preferredStaff){
  const date=get('date'),staff=get('staff');
  fillDates(date,preferredDate||date.value);fillStaff(staff,date.value,preferredStaff||staff.value);
  renderDay();
 }
 function renderDay(){
  const day=selectedDay(),shift=currentShift();get('day').replaceChildren();get('visits').replaceChildren();get('gaps').replaceChildren();
  const createButton=el('external-schedule-new');createButton.hidden=!canManage()||!shift||!!day?.closed;createButton.disabled=busy;
  if(!day){get('day').textContent='Расписание ещё не загружено.';return;}
  const heading=document.createElement('p');heading.style.cssText='font-size:13px;font-weight:600;margin:6px 0';heading.textContent=`${dateLabel(day.date)}${day.closed?' · клиника закрыта':''}`;get('day').append(heading);
  if(day.closed){get('day').append(textNode('Для выбранной даты приёмов нет.'));return;}
  if(!shift){get('day').append(textNode('Выберите сотрудника со сменой.'));return;}
  const summary=document.createElement('p');summary.style.cssText='font-size:12px;color:#64748b;margin:4px 0';summary.textContent=`Сотрудник ${shift.id} · смена 08:00–19:00 · перерыв ${fmt(shift.break.start)}–${fmt(shift.break.end)}. Время показывается как в расписании API; часовой пояс не преобразуется.`;get('day').append(summary);
  const busyBlocks=[shift.break,...shift.visits].slice().sort((a,b)=>a.start-b.start);let cursor=480;const gaps=[];
  for(const block of busyBlocks){if(block.start>cursor)gaps.push({start:cursor,end:block.start});cursor=Math.max(cursor,block.end);}if(cursor<1140)gaps.push({start:cursor,end:1140});
  if(!gaps.length){const empty=textNode('Свободных промежутков нет.');get('gaps').append(empty);}else for(const gap of gaps){const item=document.createElement('li');item.textContent=`${fmt(gap.start)}–${fmt(gap.end)} · ${gap.end-gap.start} мин.`;get('gaps').append(item);}
  if(!shift.visits.length){get('visits').append(textNode('Записей нет.'));return;}
  for(const visit of shift.visits.slice().sort((a,b)=>a.start-b.start)){
   const row=document.createElement('div');row.style.cssText='display:flex;align-items:flex-start;justify-content:space-between;gap:8px;border-top:1px solid #e2e8f0;padding:8px 0';
   const details=document.createElement('div');details.style.cssText='min-width:0;font-size:12px';const time=document.createElement('strong');time.textContent=`${fmt(visit.start)}–${fmt(visit.end)}`;const label=document.createElement('div');label.textContent=serviceLabel(shift.id,visit.si,visit.ui);details.append(time,label);row.append(details);
   if(canManage()){
    const actions=document.createElement('div');actions.style.cssText='display:flex;gap:4px;flex-shrink:0';
    const edit=document.createElement('button');edit.type='button';edit.textContent='Изменить';edit.onclick=()=>openEditor({day,shift,visit});
    const remove=document.createElement('button');remove.type='button';remove.textContent='Удалить';remove.className='danger';remove.onclick=()=>deleteVisit(visit,day,shift);
    actions.append(edit,remove);row.append(actions);
   }
   get('visits').append(row);
  }
 }
 function textNode(value){const p=document.createElement('p');p.style.cssText='font-size:12px;color:#64748b;margin:6px 0';p.textContent=value;return p;}
 function fillEditorStaff(preferred){fillStaff(get('editStaff'),get('editDate').value,preferred);}
 function fillServices(preferred){
  const select=get('service'),staffId=get('editStaff').value,employee=employeesById.get(staffId);select.replaceChildren();
  if(!employee){addOption(select,'Сначала выберите смену','',true);select.disabled=true;updatePreview();return;}
  select.disabled=false;
  employee.services.forEach((service,si)=>service.subServices.forEach((sub,ui)=>addOption(select,`${service.name} — ${sub.name} · ${sub.durationMinutes} мин.`,`${si}:${ui}`)));
  const wanted=typeof preferred==='string'&&Array.from(select.options).some(option=>option.value===preferred)?preferred:select.options[0]?.value||'';select.value=wanted;updatePreview();
 }
 function selectedService(){
  const [siText,uiText]=(get('service').value||'').split(':');
  const si=Number(siText),ui=Number(uiText),employeeId=get('editStaff').value,chosen=serviceFor(employeeId,si,ui);
  return chosen?{si,ui,employeeId,chosen}:null;
 }
 function editorSelection(){
  const selection=selectedService(),start=parseTime(get('start').value),date=get('editDate').value;
  if(!selection||start===null)return null;
  const duration=selection.chosen.sub.durationMinutes,end=start+duration;
  return {date,employeeId:selection.employeeId,start,si:selection.si,ui:selection.ui,duration,end};
 }
 function updatePreview(){
  const value=editorSelection(),manager=canManage(),save=get('save');let issue='';
  if(!manager)issue='Только управляющий может менять демо-расписание.';
  else if(!value)issue='Выберите дату, сотрудника, услугу и время.';
  else if(!selectedDay(value.date)||selectedDay(value.date).closed)issue='Выберите рабочую дату.';
  else if(value.start<480||value.start%5!==0||value.end>1140)issue='Время должно быть в пределах 08:00–19:00 с шагом 5 минут.';
  else{
   const shift=currentShift(value.date,value.employeeId),skipId=editing?.visit?.id||'';
   if(!shift)issue='У выбранного сотрудника нет смены в этот день.';
   else if([shift.break,...shift.visits.filter(visit=>visit.id!==skipId)].some(block=>value.start<block.end&&value.end>block.start))issue='Интервал пересекается с перерывом или другой записью.';
  }
  get('preview').textContent=value?`Длительность ${value.duration} мин. · окончание ${fmt(value.end)}${issue?' · '+issue:''}`:issue;
  get('preview').style.color=issue?'#be123c':'#475569';save.disabled=busy||!!issue;
 }
 function openEditor(record){
  if(!canManage())return;
  editing=record||null;const date=record?.day.date||get('date').value,staffId=record?.shift.id||get('staff').value;
  get('editor').hidden=false;get('editorInfo').textContent=record?`Изменение или перенос записи ${fmt(record.visit.start)}–${fmt(record.visit.end)}. CRM-данные пациента не используются.`:'Создание записи в общем демо-расписании. Пациенту будет назначен случайный тестовый код.';
  fillDates(get('editDate'),date);fillEditorStaff(staffId);const preferred=record?`${record.visit.si}:${record.visit.ui}`:'';fillServices(preferred);
  const suggested=record?.visit.start??firstFreeStart(currentShift(get('editDate').value,get('editStaff').value),selectedService()?.chosen.sub.durationMinutes||30);
  get('start').value=suggested===null||suggested===undefined?'':fmt(suggested);updatePreview();get('save').textContent=record?'Сохранить изменения':'Создать запись';
 }
 function closeEditor(){editing=null;get('editor').hidden=true;get('start').value='';get('preview').textContent='';get('save').disabled=true;}
 function mutationMessage(action,auditRecorded){
  return `${action}${auditRecorded===false?' Изменение применено во внешнем сервисе, но его не удалось записать в журнал CRM.':''}`;
 }
 async function refreshSchedule({preserveFeedback=false}={}){
  if(!canView()||!window.crmApi)return false;
  const ticket=++sequence,userId=window.crmUser.id,previousDate=get('date').value,previousStaff=get('staff').value;let loaded=false;busy=true;days=[];employees=[];employeesById.clear();closeEditor();renderFilters('','');get('refresh').disabled=true;get('newButton').disabled=true;
  if(!preserveFeedback)setFeedback('Загрузка расписания из внешнего демо API…');
  try{
   const [schedule,catalog]=await Promise.all([window.crmApi('/api/external-schedule'),window.crmApi('/api/external-schedule/catalog')]);
   if(ticket!==sequence||window.crmUser?.id!==userId)return false;
   days=Array.isArray(schedule.days)?schedule.days:[];employees=Array.isArray(catalog.employees)?catalog.employees:[];employeesById=new Map(employees.map(item=>[item.id,item]));
   renderFilters(previousDate,previousStaff);loaded=true;if(!preserveFeedback)setFeedback(`Загружено дней: ${days.length}. Изменения видны всем пользователям внешнего демо API и могут быть сброшены при перезапуске сервера.`, 'warning');
  }catch(error){if(ticket===sequence&&window.crmUser?.id===userId&&error.message!=='session_changed')setFeedback(error.message,'error');}
  finally{if(ticket===sequence){busy=false;get('refresh').disabled=false;get('newButton').disabled=false;renderDay();updatePreview();}}
  return loaded;
 }
 async function commitMutation(method,id,input){
  const userId=window.crmUser?.id;if(!canManage()||busy)return;
  const path=method==='POST'?'/api/manage/external-schedule':'/api/manage/external-schedule/'+encodeURIComponent(id);
  busy=true;get('save').disabled=true;get('refresh').disabled=true;setFeedback('Отправка операции во внешний сервис…');
  try{
   const result=await window.crmApi(path,method,input);
   if(window.crmUser?.id!==userId)return;
   days=Array.isArray(result.days)?result.days:days;closeEditor();renderFilters(get('date').value,get('staff').value);setFeedback(mutationMessage(method==='POST'?'Запись создана в демо-расписании.':'Запись изменена в демо-расписании.',result.auditRecorded),result.auditRecorded===false?'warning':'info');
  }catch(error){
   if(window.crmUser?.id!==userId||error.message==='session_changed')return;
   const uncertain=error.details?.unknownOutcome===true;setFeedback(uncertain?'Результат операции неизвестен. Сначала обновите расписание и проверьте запись; не повторяйте операцию вслепую.':error.message,'error');
   const refreshed=await refreshSchedule({preserveFeedback:true});
   if(uncertain&&window.crmUser?.id===userId)setFeedback(refreshed?'Результат операции неизвестен. Расписание обновлено; проверьте его перед повтором.':'Результат операции неизвестен, а расписание сейчас не удалось перечитать. Не повторяйте операцию до ручной сверки.','warning');
  }finally{busy=false;get('refresh').disabled=false;get('newButton').disabled=false;updatePreview();}
 }
 async function saveEditor(){
  if(!canManage()||busy)return;
  const value=editorSelection();if(!value){updatePreview();return;}
  const shift=currentShift(value.date,value.employeeId),skipId=editing?.visit?.id||'';
  if(!shift||[shift.break,...shift.visits.filter(visit=>visit.id!==skipId)].some(block=>value.start<block.end&&value.end>block.start)){updatePreview();return;}
  const payload={date:value.date,employeeId:value.employeeId,start:value.start,si:value.si,ui:value.ui};
  const message=editing?`Изменить или перенести запись на ${dateLabel(value.date)} ${fmt(value.start)}?`:`Создать запись ${dateLabel(value.date)} ${fmt(value.start)} в общем демо-расписании?`;
  if(!window.confirm(message+'\n\nЭто публичный тестовый сервис без авторизации. Не передаются имя, телефон или карточка пациента CRM.'))return;
  await commitMutation(editing?'PUT':'POST',editing?.visit.id,payload);
 }
 async function deleteVisit(visit,day,shift){
  if(!canManage()||busy)return;
  if(!window.confirm(`Удалить демо-запись ${dateLabel(day.date)} ${fmt(visit.start)}–${fmt(visit.end)} у сотрудника ${shift.id}?\n\nОперация изменит общее публичное демо-расписание.`))return;
  const userId=window.crmUser?.id;busy=true;get('refresh').disabled=true;setFeedback('Удаление записи…');
  try{
   const result=await window.crmApi('/api/manage/external-schedule/'+encodeURIComponent(visit.id),'DELETE');if(window.crmUser?.id!==userId)return;
   days=Array.isArray(result.days)?result.days:days;renderFilters(get('date').value,get('staff').value);setFeedback(mutationMessage('Запись удалена из демо-расписания.',result.auditRecorded),result.auditRecorded===false?'warning':'info');
  }catch(error){
   if(window.crmUser?.id!==userId||error.message==='session_changed')return;
   const uncertain=error.details?.unknownOutcome===true;setFeedback(uncertain?'Результат удаления неизвестен. Сначала обновите расписание; не повторяйте удаление вслепую.':error.message,'error');
   const refreshed=await refreshSchedule({preserveFeedback:true});if(uncertain&&window.crmUser?.id===userId)setFeedback(refreshed?'Результат удаления неизвестен. Расписание обновлено; проверьте наличие записи.':'Результат удаления неизвестен, а расписание не удалось перечитать. Не повторяйте удаление до ручной сверки.','warning');
  }finally{busy=false;get('refresh').disabled=false;renderDay();}
 }
 function open(){
  if(!window.crmUser){window.toast?.('Войдите в CRM, чтобы открыть расписание.');return;}
  if(!canView()){window.toast?.('Нет прав на просмотр расписания.');return;}
  modal.classList.add('open');closeEditor();setFeedback('Загрузка…');void refreshSchedule();
 }
 function close(){++sequence;modal.classList.remove('open');closeEditor();}
 get('date').addEventListener('change',()=>{fillStaff(get('staff'),get('date').value);renderDay();});
 get('staff').addEventListener('change',renderDay);
 get('refresh').addEventListener('click',()=>void refreshSchedule());
 el('external-schedule-new').addEventListener('click',()=>openEditor(null));
 get('editDate').addEventListener('change',()=>{fillEditorStaff();fillServices();const next=firstFreeStart(currentShift(get('editDate').value,get('editStaff').value),selectedService()?.chosen.sub.durationMinutes||30,editing?.visit.id||'');get('start').value=next===null?'':fmt(next);updatePreview();});
 get('editStaff').addEventListener('change',()=>{fillServices();const next=firstFreeStart(currentShift(get('editDate').value,get('editStaff').value),selectedService()?.chosen.sub.durationMinutes||30,editing?.visit.id||'');get('start').value=next===null?'':fmt(next);updatePreview();});
 get('service').addEventListener('change',()=>{const next=firstFreeStart(currentShift(get('editDate').value,get('editStaff').value),selectedService()?.chosen.sub.durationMinutes||30,editing?.visit.id||'');if(next!==null&&!editing)get('start').value=fmt(next);updatePreview();});
 get('start').addEventListener('input',updatePreview);get('save').addEventListener('click',saveEditor);
 el('external-schedule-editor-cancel').addEventListener('click',closeEditor);
 window.crmOpenExternalSchedule=open;window.crmCloseExternalSchedule=close;window.crmExternalScheduleRefresh=refreshSchedule;
})();
