/* The staff assistant never sends messages to patients and cannot write without confirmation. */
(() => {
 const el=id=>document.getElementById(id);let revision=0,busy=false,availabilitySeq=0;const channelNames={telegram:'Telegram',vk:'VK',whatsapp:'WhatsApp',gmail:'Gmail',mailru:'Mail.ru'};
 function say(value,who='Помощник'){const p=document.createElement('div');p.style.cssText='margin:8px 0;overflow-wrap:anywhere';const head=document.createElement('strong');head.textContent=who+': ';p.append(head,document.createTextNode(value));el('assistant-feed').append(p);el('assistant-feed').scrollTop=el('assistant-feed').scrollHeight;return p;}
 function contextLabel(){const chat=window.crmSelectedChat?.();el('assistant-context').textContent=chat?'Выбранный диалог · '+(channelNames[chat.channel]||'канал')+': '+chat.name+' (ID '+chat.id+')':'Для задачи и пересказа сначала откройте диалог. Поиск, задачи и доступность из ручной выгрузки доступны без выбранного чата.';return chat;}
 function resultList(items,type){if(!items.length){say(type==='tasks'?'У вас нет открытых задач, назначенных вашей учётной записи.':'Совпадений не найдено. Укажите не менее двух букв или трёх цифр.');return;}const box=document.createElement('div');box.style.cssText='display:flex;flex-direction:column;align-items:flex-start;gap:5px;margin:8px 0';
  for(const item of items){const b=document.createElement('button');b.type='button';b.className='badge';b.style.whiteSpace='normal';b.textContent=type==='tasks'?item.title+' · '+(item.patient||'без пациента')+(item.dueAt?' · '+new Date(item.dueAt).toLocaleString('ru-RU'):''):(channelNames[item.kind]?channelNames[item.kind]+' · ':'Карточка · ')+(item.name||'Без имени')+(item.phone?' · '+item.phone:'')+(item.source==='telegram'?' · телефон не проверен':'');b.onclick=()=>{window.crmCloseAssistant();if(type==='tasks')window.crmOpenTaskById(item.id);else window.crmOpenPatientRef(item.id);};box.append(b);}el('assistant-feed').append(box);
 }
 function availabilityStatusLabel(meta){
  if(!meta||meta.source!=='manual_csv')return 'Расписание не загружено. ИИ не может проверить доступность в МИС.';
  const when=meta.importedAt?new Date(meta.importedAt).toLocaleString('ru-RU'):'время неизвестно';
  return `Ручная CSV-выгрузка: ${meta.rowCount||0} интервалов, загружена ${when}. Онлайн-связи с МИС нет.`+(meta.stale?' Выгрузка старше 24 часов — поиск не покажет слоты.':'');
 }
 function localDate(offset=0){const d=new Date();d.setDate(d.getDate()+offset);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');}
 async function refreshAvailabilityStatus(){
  const panel=el('availability-import-panel'),status=el('availability-source-status');if(panel)panel.hidden=window.crmUser?.role!=='manager';if(!window.crmUser||!status)return;
  try{const meta=await window.crmApi('/api/availability/status');status.textContent=availabilityStatusLabel(meta);status.dataset.source=meta.source||'none';}
  catch(e){status.textContent='Не удалось проверить состояние ручной выгрузки: '+e.message;}
 }
 function availabilityCard(meta){
  const card=document.createElement('div');card.style.cssText='border:1px solid #e2e8f0;border-radius:10px;padding:10px;margin:8px 0';
  const heading=document.createElement('strong');heading.textContent='Поиск по ручной выгрузке расписания';card.append(heading);
  const note=document.createElement('p');note.style.cssText='font-size:12px;color:#92400e;margin:6px 0';note.textContent=availabilityStatusLabel(meta)+' Перед подтверждением сотрудник проверяет слот в МИС; поиск не создаёт запись.';card.append(note);
  const form=document.createElement('div');form.className='form-grid';const prefix='availability-search-'+(++availabilitySeq);
  const addField=(label,type,id,placeholder='')=>{const wrap=document.createElement('div');wrap.className='form-field';const l=document.createElement('label');l.htmlFor=id;l.textContent=label;const input=document.createElement('input');input.type=type;input.id=id;input.maxLength=type==='text'?120:undefined;input.placeholder=placeholder;wrap.append(l,input);form.append(wrap);return input;};
  const from=addField('Дата с','date',prefix+'-from');from.value=localDate(0);const to=addField('Дата по','date',prefix+'-to');to.value=localDate(7);
  const doctor=addField('Врач — необязательно','text',prefix+'-doctor','Имя врача');const service=addField('Услуга — необязательно','text',prefix+'-service','Название услуги');const clinic=addField('Филиал — необязательно','text',prefix+'-clinic','Название филиала');card.append(form);
  const actions=document.createElement('div');actions.className='modal-actions';const searchButton=document.createElement('button');searchButton.type='button';searchButton.className='ok';searchButton.textContent='Искать окна';const clearButton=document.createElement('button');clearButton.type='button';clearButton.textContent='Очистить фильтры';actions.append(searchButton,clearButton);card.append(actions);
  const result=document.createElement('div');result.setAttribute('role','status');result.style.cssText='font-size:12px;margin-top:8px;white-space:pre-wrap';card.append(result);
  clearButton.onclick=()=>{doctor.value='';service.value='';clinic.value='';from.value=localDate(0);to.value=localDate(7);result.replaceChildren();};
  searchButton.onclick=async()=>{searchButton.disabled=true;result.textContent='Проверка ручной выгрузки…';try{
    const data=await window.crmApi('/api/assistant/availability/search','POST',{from:from.value,to:to.value,doctor:doctor.value,service:service.value,clinic:clinic.value});result.replaceChildren();
    if(data.status==='unavailable'){result.textContent=data.reason==='stale'?'Выгрузка устарела. Управляющий должен загрузить актуальный CSV.':'Расписание не загружено. Управляющий может загрузить CSV.';return;}
    if(!data.slots.length){result.textContent='Подходящих окон в ручной выгрузке не найдено.';}
    else{const intro=document.createElement('p');intro.textContent=`Найдено окон: ${data.slots.length}${data.truncated?' (показаны первые 50)':''}.`;result.append(intro);
      for(const slot of data.slots){const row=document.createElement('p');row.style.margin='5px 0';const minutes=(Number(slot.end.slice(0,2))*60+Number(slot.end.slice(3,5)))-(Number(slot.start.slice(0,2))*60+Number(slot.start.slice(3,5)));row.textContent=`${slot.date} · ${slot.start}–${slot.end} (${minutes} мин) · ${slot.doctor} · ${slot.service} · ${slot.clinic} · ${slot.timezone}`;result.append(row);}}
    const footer=document.createElement('p');footer.style.cssText='color:#92400e;margin-top:8px';footer.textContent=`Ручная CSV-выгрузка загружена ${new Date(data.importedAt).toLocaleString('ru-RU')}. Это не онлайн-проверка МИС и не запись.`;result.append(footer);
   }catch(e){result.textContent=e.message;}finally{searchButton.disabled=false;}};
  el('assistant-feed').append(card);return card;
 }
 window.crmAvailabilityRefreshStatus=refreshAvailabilityStatus;
 window.crmDownloadAvailabilityTemplate=function(){const csv='doctor,service,clinic,date,start,end,timezone\r\n',blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='cliniccrm-availability-template.csv';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);};
 window.crmImportAvailability=async function(){
  if(window.crmUser?.role!=='manager'){el('availability-import-feedback').textContent='Загружать расписание может только управляющий.';return;}
  const input=el('availability-csv-file'),file=input?.files?.[0],button=el('availability-import-button'),feedback=el('availability-import-feedback');if(!file){feedback.textContent='Выберите CSV-файл.';return;}if(file.size>512*1024){feedback.textContent='Файл превышает 512 КБ.';return;}
  if(!window.confirm('Загрузка полностью заменит текущую ручную выгрузку. Продолжить?'))return;
  const userId=window.crmUser.id;button.disabled=true;feedback.textContent='Проверка CSV…';try{const csv=await file.text();const result=await window.crmApi('/api/manage/availability/import','POST',{csv});if(window.crmUser?.id!==userId)return;feedback.textContent=`Загружено интервалов: ${result.rowCount}. ${new Date(result.importedAt).toLocaleString('ru-RU')}. Онлайн-связи с МИС нет.`;input.value='';await refreshAvailabilityStatus();}
  catch(e){if(window.crmUser?.id===userId)feedback.textContent=e.message;}
  finally{button.disabled=false;}
 };
 window.crmOpenAvailability=function(){if(!window.crmUser)return;window.crmOpenAssistant();window.crmAssistantExample('Покажи свободные окна');window.crmAssistantSend();};
 function proposalCard(p){
  const card=document.createElement('div');card.dataset.recoveryChat=p.chatId;card.style.cssText='border:1px solid #e2e8f0;border-radius:10px;padding:10px;margin:8px 0';const info=document.createElement('p');info.textContent='Предложение: новая задача для диалога '+(channelNames[p.channel]||'канала')+' «'+p.chatName+'» (ID '+p.chatId+'). Пока ничего не создано. Сверьте с перепиской.';card.append(info);
  const form=document.createElement('div');form.className='form-grid';
  const field=(label,input)=>{const box=document.createElement('div');box.className='form-field';const l=document.createElement('label');l.textContent=label;box.append(l,input);form.append(box);};
  const title=document.createElement('input');title.maxLength=160;title.value=p.title;title.setAttribute('aria-label','Название предлагаемой задачи');field('Название задачи',title);
  const staff=document.createElement('select');staff.setAttribute('aria-label','Ответственный предлагаемой задачи');window.crmFillStaff(staff,p.defaultAssignee);field('Ответственный',staff);
  const due=document.createElement('input');due.type='datetime-local';due.setAttribute('aria-label','Срок предлагаемой задачи');field('Срок — необязательно',due);card.append(form);
  const err=document.createElement('p');err.style.cssText='color:#e11d48;font-size:12px';err.setAttribute('role','alert');card.append(err);const actions=document.createElement('div');actions.className='modal-actions';const cancel=document.createElement('button');cancel.type='button';cancel.textContent='Отменить предложение';const confirm=document.createElement('button');confirm.type='button';confirm.className='ok';confirm.textContent='Подтвердить и создать задачу';actions.append(cancel,confirm);card.append(actions);el('assistant-feed').append(card);
  cancel.onclick=()=>{confirm.disabled=true;cancel.disabled=true;delete card.dataset.recoveryChat;window.crmUiState?.capture();err.textContent='Предложение отменено, задача не создана.';};
  confirm.onclick=async()=>{const current=window.crmSelectedChat?.();if(!current||current.id!==p.chatId){err.textContent='Сначала снова откройте исходный диалог.';return;}const value=title.value.trim(),date=due.value?new Date(due.value):null;if(!value||value.length>160||(date&&Number.isNaN(date.getTime()))){err.textContent='Проверьте название и срок.';return;}const actingUser=window.crmUser?.id;confirm.disabled=true;cancel.disabled=true;err.textContent='';try{const result=await window.crmApi('/api/assistant/proposals/confirm','POST',{proposalId:p.proposalId,title:value,assigneeUserId:staff.value,dueAt:date?date.toISOString():null,reviewed:true});if(window.crmUser?.id!==actingUser||!card.isConnected)return;info.textContent='Задача создана: '+result.task.title+' · '+(channelNames[p.channel]||'канал')+': '+p.chatName;await window.crmSaved(confirm);if(window.crmUser?.id!==actingUser||!card.isConnected)return;form.remove();actions.remove();delete card.dataset.recoveryChat;window.crmUiState?.capture();await window.crmRefreshManual();}catch(e){if(window.crmUser?.id!==actingUser||!card.isConnected)return;err.textContent=e.message;if(e.code==='already_created'){info.textContent='Задача уже создана. Проверьте список задач.';form.remove();actions.remove();delete card.dataset.recoveryChat;window.crmUiState?.capture();}else{confirm.disabled=false;cancel.disabled=false;}}};
 }
 window.crmCaptureAssistantDrafts=()=>Array.from(el('assistant-feed').children).flatMap(card=>{if(card._recoveredDraft)return [card._recoveredDraft];const chat=card.dataset.recoveryChat,title=card.querySelector('input[aria-label="Название предлагаемой задачи"]'),staff=card.querySelector('select[aria-label="Ответственный предлагаемой задачи"]'),due=card.querySelector('input[type="datetime-local"]');return chat&&title?[{chat,title:title.value,assignee:staff?.value||'',due:due?.value||''}]:[];});
 window.crmRestoreAssistantDrafts=function(drafts){for(const draft of Array.isArray(drafts)?drafts:[]){if(typeof draft.chat!=='string'||!/^(?:-?\d{1,20}|(?:vk|wa)_-?\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})$/.test(draft.chat)||typeof draft.title!=='string'||draft.title.length>160)continue;const card=document.createElement('div');card._recoveredDraft={chat:draft.chat,title:draft.title,assignee:typeof draft.assignee==='string'?draft.assignee:'',due:typeof draft.due==='string'?draft.due:''};const who=window.crmStaff.find(u=>u.id===card._recoveredDraft.assignee)?.name||'не указан';const note=document.createElement('p');note.textContent='Восстановлен текст предложения для диалога '+draft.chat+'. Проверьте список задач: предложение могло быть уже подтверждено. Чтобы создать задачу, подготовьте предложение заново.';const input=document.createElement('textarea');input.readOnly=true;input.rows=3;input.style.cssText='width:100%;margin:6px 0';input.value='Задача: '+draft.title+'\nОтветственный: '+who+'\nСрок: '+(card._recoveredDraft.due||'не указан');card.append(note,input);el('assistant-feed').append(card);}};
 window.crmOpenAssistant=()=>{if(!window.crmUser)return;el('crm-assistant-modal').classList.add('open');contextLabel();el('assistant-error').textContent='';el('assistant-input').focus();void refreshAvailabilityStatus();};
 window.crmCloseAssistant=()=>{++revision;el('crm-assistant-modal').classList.remove('open');};
 window.crmAssistantReset=()=>{window.crmCloseAssistant();el('assistant-feed').replaceChildren();el('assistant-input').value='';el('assistant-error').textContent='';};
 window.crmAssistantExample=value=>{el('assistant-input').value=value;el('assistant-input').focus();};
 window.crmAssistantSend=async function(){if(busy)return;const input=el('assistant-input'),query=input.value.trim();if(!query)return;const chat=contextLabel(),currentRevision=revision;say(query,'Вы');input.value='';el('assistant-error').textContent='';busy=true;el('assistant-send').disabled=true;
  try{const data=await window.crmApi('/api/assistant/command','POST',{text:query,chatId:chat?.id||''});if(currentRevision!==revision)return;
   if(data.type==='search'){say('Результаты поиска:');resultList(data.items,'search');}
   else if(data.type==='tasks'){say('Открытые задачи, назначенные вам:');resultList(data.items,'tasks');}
   else if(data.type==='availability_form'){say('Поиск окон доступен только по ручной CSV-выгрузке. Это не онлайн-проверка МИС.');availabilityCard(data.schedule);}
   else if(data.type==='summary'){say('ИИ пересказал '+data.messageCount+' последних сообщений диалога «'+data.chatName+'»'+(data.truncated?' (история сокращена)':'')+'. Проверьте по оригиналу:\n'+data.summary);}
   else if(data.type==='proposal'){say('Подготовлено предложение по '+data.messageCount+' последним сообщениям'+(data.truncated?' (история сокращена)':'')+'.');proposalCard(data);}
   else say(data.message||'Команда не распознана.');
  }catch(e){if(currentRevision===revision)el('assistant-error').textContent=e.message;}finally{busy=false;el('assistant-send').disabled=false;}
 };
})();
