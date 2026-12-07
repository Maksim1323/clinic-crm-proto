'use strict';
// Isolated experimental role interface. It is usable only with the server's
// test-only restrictedMode capability; hiding elements is not authorization.
(()=>{
 let root=null,timer=null,epoch=0,selected='',view='chats',busy=false,owner='';
 function remember(){if(!owner||!root||window.crmUser?.role!=='operator')return;try{sessionStorage.setItem('cliniccrm.restricted.'+owner,JSON.stringify({selected,view,composer:box('composer')?.value||''}));}catch(_){}}
 function recalled(){try{const v=JSON.parse(sessionStorage.getItem('cliniccrm.restricted.'+owner)||'null');return v&&typeof v.selected==='string'&&(v.selected===''||/^-?\d{1,20}$/.test(v.selected))&&['chats','tasks'].includes(v.view)&&typeof v.composer==='string'&&v.composer.length<=4096?v:null;}catch(_){return null;}}
 const node=(tag,cls,label)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(label!==undefined)n.textContent=label;return n;};
 function button(label,handler){const b=node('button','badge',label);b.type='button';b.addEventListener('click',handler);return b;}
 const box=id=>root?.querySelector('[data-box="'+id+'"]');
 function region(parent,id,cls){const n=node('div',cls);n.dataset.box=id;parent.append(n);return n;}
 function error(e){if(root&&e.message!=='session_changed')box('error').textContent=e.message;}
 function band(x){return x?x.from+'–'+x.to:'Недостаточно данных';}
 async function manager(){
  const ticket=epoch,data=await window.crmApi('/api/manage/overview');if(ticket!==epoch||!root)return;
  const target=box('metrics');target.replaceChildren();
  for(const [key,label] of [['conversations','Диалоги'],['awaitingEmployee','Ожидают сотрудника'],['openTasks','Открытые задачи'],['overdueTasks','Просроченные задачи']]){const card=node('div','restricted-metric');card.append(node('span','',label),node('strong','',band(data.metrics[key])));target.append(card);}
 }
 function financePanel(parent){
  const area=region(parent,'finance','restricted-finance');area.append(node('h2','','Финансы за месяц'),node('p','restricted-note','Ручной ввод агрегированных данных управляющим. Не вводите сведения о пациентах. Данные не сверены с кассой или банком.'));
  const draftKey='cliniccrm.finance-draft.'+owner;function readDraft(){try{const d=JSON.parse(sessionStorage.getItem(draftKey)||'null');if(!d||!/^(?:20\d\d|2100)-(?:0[1-9]|1[0-2])$/.test(d.period)||!Number.isSafeInteger(d.version)||d.version<0||!d.inputs||typeof d.inputs!=='object')return null;for(const key of ['revenue','expenses','cashBalance','revenuePlan','receiptCount'])if(typeof d.inputs[key]!=='string'||d.inputs[key].length>18)return null;return d;}catch(_){return null;}}function clearDraft(){try{sessionStorage.removeItem(draftKey);}catch(_){}}
  let draft=readDraft();const period=document.createElement('input');period.type='month';period.setAttribute('aria-label','Период финансов');const today=new Date();period.value=draft?.period||today.getFullYear()+'-'+String(today.getMonth()+1).padStart(2,'0');area.append(period);
  const form=node('div','restricted-finance-form'),inputs={};for(const [key,label] of [['revenue','Выручка, ₽'],['expenses','Расходы, ₽'],['cashBalance','Остаток денег, ₽'],['revenuePlan','План выручки, ₽'],['receiptCount','Количество чеков']]){const wrap=node('label','restricted-finance-field',label),input=document.createElement('input');input.type='text';input.inputMode=key==='receiptCount'?'numeric':'decimal';input.maxLength=18;input.dataset.finance=key;input.addEventListener('input',()=>{dirty=true;saveDraft();});wrap.append(input);form.append(wrap);inputs[key]=input;}area.append(form);
  const summary=region(area,'finance-summary','restricted-note'),message=region(area,'finance-message','restricted-error');message.setAttribute('role','status');let version=0,currentPeriod=period.value,dirty=false,sequence=0,saving=false,loading=false,loaded=false;function lock(value){period.disabled=value;for(const input of Object.values(inputs))input.disabled=value;}
  function saveDraft(){try{sessionStorage.setItem(draftKey,JSON.stringify({period:currentPeriod,version,inputs:Object.fromEntries(Object.entries(inputs).map(([key,input])=>[key,input.value]))}));}catch(_){}}
  function money(v){return v===null?'Нет данных':(v/100).toLocaleString('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2})+' ₽';}
  function show(d){const c=d.calculated;summary.textContent='Результат (выручка − расходы): '+money(c.operatingResult)+' · Отклонение от плана: '+money(c.planDifference)+(c.planDifferencePercent===null?'':' ('+c.planDifferencePercent+'%)')+' · Средний чек: '+money(c.averageReceipt)+(d.values?.receiptCount!==null&&d.values?.receiptCount<5?' (скрыт для малой группы)':'')+'\n'+(d.summary||[]).join(' ');}
  async function load(){const selectedPeriod=period.value,id=++sequence,ticket=epoch;message.textContent='';loading=true;loaded=false;lock(true);try{const d=await window.crmApi('/api/manage/finance?period='+encodeURIComponent(selectedPeriod));if(ticket!==epoch||id!==sequence||!root)return;currentPeriod=selectedPeriod;version=d.version;for(const [key,input] of Object.entries(inputs)){const v=d.values?.[key];input.value=v===null||v===undefined?'':key==='receiptCount'?String(v):(v/100).toFixed(2);}dirty=false;loaded=true;show(d);if(draft&&draft.period===currentPeriod){for(const [key,input] of Object.entries(inputs))input.value=draft.inputs[key];dirty=true;if(version!==draft.version){version=draft.version;message.textContent='Отчёт изменился. Скопируйте черновик, затем откройте период заново.';}}}catch(e){if(ticket===epoch&&id===sequence){period.value=currentPeriod;message.textContent=e.message;}}finally{if(id===sequence){loading=false;lock(false);}}}
  function openPeriod(){if(dirty||saving){period.value=currentPeriod;message.textContent='Сначала сохраните введённые данные.';return;}void load();}period.addEventListener('change',openPeriod);area.append(button('Открыть период',openPeriod),button('Отбросить черновик',()=>{if(saving||loading)return;clearDraft();draft=null;dirty=false;void load();}));
  const saveButton=button('Сохранить финансовые данные',async()=>{if(saving||loading)return;if(!loaded){message.textContent='Сначала загрузите период.';return;}message.textContent='';const values={};try{for(const [key,input] of Object.entries(inputs)){const raw=input.value.trim();if(!raw){values[key]=null;continue;}if(key==='receiptCount'){if(!/^\d{1,9}$/.test(raw))throw Error('Количество чеков должно быть целым числом.');values[key]=Number(raw);continue;}if(!/^-?\d{1,12}(?:[.,]\d{1,2})?$/.test(raw)||(key!=='cashBalance'&&raw.startsWith('-')))throw Error('Укажите сумму в рублях, не более двух знаков после запятой.');const negative=raw.startsWith('-'),parts=raw.replace('-','').replace(',','.').split('.');values[key]=(Number(parts[0])*100+Number((parts[1]||'').padEnd(2,'0')))*(negative?-1:1);}
   saving=true;saveButton.disabled=true;lock(true);const ticket=epoch,d=await window.crmApi('/api/manage/finance','PUT',{period:currentPeriod,expectedVersion:version,values});if(ticket!==epoch||!root)return;version=d.version;dirty=false;draft=null;clearDraft();show(d);message.textContent='Сохранено.';
  }catch(e){message.textContent=e.message;}finally{saving=false;saveButton.disabled=false;lock(false);}});area.append(saveButton);void load();
 }
 async function tasks(){
  const ticket=epoch,data=await window.crmApi('/api/operator/tasks');if(ticket!==epoch||!root)return;const list=box('tasks');list.replaceChildren();
  for(const t of data.items){const row=node('div','restricted-item');const label=node('span','',t.title+' · '+(t.due||'без срока'));row.append(label,button(t.done?'Вернуть в работу':'Выполнено',async()=>{try{await window.crmApi('/api/operator/tasks/'+encodeURIComponent(t.id)+'/complete','POST',{done:!t.done,expectedVersion:t.version});await tasks();}catch(e){error(e);}}));list.append(row);}
  if(!data.items.length)list.append(node('p','','Назначенных задач нет.'));
 }
 async function chat(){
  if(!selected)return;const id=selected,ticket=epoch,data=await window.crmApi('/api/telegram/conversations/'+encodeURIComponent(id));if(ticket!==epoch||!root||selected!==id)return;
  box('chat-title').textContent=data.name||'Диалог';box('chat-status').textContent=data.handoff?.reason||({ai:'ИИ отвечает',waiting:'Ожидает сотрудника',assigned:'В работе сотрудника'}[data.mode]||'');const feed=box('messages');feed.replaceChildren();
  for(const m of data.messages){const p=node('p',m.direction==='in'?'restricted-in':'restricted-out');p.textContent=m.text;feed.append(p);}
 }
 async function chats(){
  const ticket=epoch,data=await window.crmApi('/api/telegram/conversations');if(ticket!==epoch||!root)return;const list=box('chats');list.replaceChildren();
  for(const c of data.items){const b=button(c.name||'Диалог',async()=>{selected=c.id;box('composer').value='';box('chat-panel').hidden=false;remember();try{await chat();}catch(e){error(e);}});b.className='restricted-chat';list.append(b);}
  if(!data.items.length)list.append(node('p','','Диалогов пока нет.'));if(selected)await chat();
 }
 async function refresh(){if(!root||busy)return;busy=true;try{const user=await window.crmApi('/api/auth/me');if(!root)return;if(!user.restrictedMode||user.id!==window.crmUser?.id||user.role!==window.crmUser.role){window.tgLogout();return;}if(user.role==='manager')await manager();else await Promise.all([chats(),tasks()]);if(root)box('error').textContent='';}catch(e){error(e);}finally{busy=false;}}
 function stop(){++epoch;if(timer)clearInterval(timer);timer=null;busy=false;if(owner)try{sessionStorage.removeItem('cliniccrm.restricted.'+owner);sessionStorage.removeItem('cliniccrm.finance-draft.'+owner);}catch(_){}owner='';selected='';view='chats';root?.remove();root=null;document.querySelector('header.app-header').hidden=false;document.querySelector('.main-wrap').hidden=false;const opt=document.querySelector('#staff-role option[value="operator"]');opt?.remove();document.getElementById('crm-audit-toggle').hidden=false;}
 function switchView(name){view=name;box('chat-layout').hidden=name!=='chats';box('task-layout').hidden=name!=='tasks';remember();}
 async function start(user){
  stop();owner=user.id;const saved=user.role==='operator'?recalled():null,ticket=epoch;document.querySelector('header.app-header').hidden=true;document.querySelector('.main-wrap').hidden=true;root=node('main','restricted-root');root.id='restricted-root';document.body.append(root);
  const header=node('header','restricted-header');header.append(node('strong','','ClinicCRM'),node('span','',user.name+' · '+(user.role==='manager'?'Управляющий':'Оператор')));header.append(button('Выйти',()=>window.tgLogout()));root.append(header);
  const main=node('div','restricted-content');root.append(main);region(main,'error','restricted-error').setAttribute('role','alert');
  if(user.role==='manager'){
   const actions=node('div','restricted-actions');actions.append(button('Сотрудники',()=>window.crmOpenStaff()),button('Правила ИИ и передачи',()=>window.crmOpenAiSettings()));main.append(actions,node('h1','','Управление клиникой'));region(main,'metrics','restricted-metrics');
   main.append(node('p','restricted-note','Диапазоны приблизительные; значения малых групп скрыты. Повторные сравнения не гарантируют анонимность.'));financePanel(main);
   main.append(node('h2','','Показатели без источника'),node('p','restricted-note','Автоматические данные кассы и банка, конверсия, загрузка врачей, явки, отмены и качество пока недоступны: источники не подключены.'));
   document.getElementById('crm-audit-toggle').hidden=true;document.getElementById('staff-role').add(new Option('Оператор','operator'));
  }else{
   const nav=node('div','restricted-actions');nav.append(button('Переписка',()=>switchView('chats')),button('Мои задачи',()=>switchView('tasks')));main.append(nav);
   const layout=region(main,'chat-layout','restricted-layout');const sidebar=region(layout,'chats','restricted-chats'),panel=region(layout,'chat-panel','restricted-panel');panel.hidden=true;
   const title=region(panel,'chat-title','restricted-title'),status=region(panel,'chat-status','restricted-note');title.setAttribute('role','heading');title.setAttribute('aria-level','2');
   const actions=node('div','restricted-actions');for(const [name,action] of [['Принять','take'],['Вернуть ИИ','resume']])actions.append(button(name,async()=>{try{await window.crmApi('/api/telegram/conversations/'+encodeURIComponent(selected)+'/'+action,'POST',{});await chat();}catch(e){error(e);}}));panel.append(actions);region(panel,'messages','restricted-messages');
   const compose=node('div','restricted-compose'),input=node('textarea');input.dataset.box='composer';input.setAttribute('aria-label','Сообщение');input.maxLength=4096;input.addEventListener('input',remember);compose.append(input,button('Отправить',async()=>{const id=selected,text=input.value.trim();if(!id||!text)return;const original=input.value,bytes=new Uint8Array(16);try{crypto.getRandomValues(bytes);const requestId=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');await window.crmApi('/api/telegram/conversations/'+encodeURIComponent(id)+'/send','POST',{text,requestId});if(selected===id&&input.value===original){input.value='';remember();}await chat();}catch(e){error(e);}}));panel.append(compose);
   const taskLayout=region(main,'task-layout','');taskLayout.hidden=true;taskLayout.append(node('h1','','Мои задачи'));region(taskLayout,'tasks','restricted-tasks');if(saved){selected=saved.selected;input.value=saved.composer;panel.hidden=!selected;}switchView(saved?.view||'chats');
  }
  await refresh();if(ticket===epoch&&root)timer=setInterval(refresh,10000);
 }
 window.crmRestricted={start,stop};
})();
