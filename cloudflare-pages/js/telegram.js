/* Session token is kept in sessionStorage for reloads; passwords are never stored. */
(() => {
  let adminToken = '', currentChat = null, poller = null, isSending = false, isResuming = false, telegramItems = [], sessionVersion = 0, isLoggingIn = false, patientLoaded = false, patientRevision = 0, loadSequence=0, selectedChatName='', selectedAssigneeId='',selectedPatientReference='',selectedChannel='telegram';
  const el = id => document.getElementById(id);
  const sessionKey='cliniccrm.session.v1';
  function readSession(){try{return sessionStorage.getItem(sessionKey)||'';}catch(_){return '';}}
  function writeSession(token){try{if(token)sessionStorage.setItem(sessionKey,token);else sessionStorage.removeItem(sessionKey);return true;}catch(_){return false;}}

  function uniqueRequestId() {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
      throw new Error('Для безопасной отправки откройте сайт по HTTPS.');
    }
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  const text = (tag, value, cls) => { const node=document.createElement(tag); if(cls)node.className=cls;node.textContent=value;return node; };
  async function api(url, method='GET', payload) {
    const version = sessionVersion, token = adminToken;
    let response;
    try {
      response=await fetch(window.crmApiUrl(url),{method,headers:{'Authorization':'Bearer '+token,...(payload?{'Content-Type':'application/json'}:{})},...(payload?{body:JSON.stringify(payload)}:{}),cache:'no-store'});
    } catch (_) { if(version!==sessionVersion)throw new Error('session_changed');throw new Error('Сервер недоступен. Проверьте js/config.js, HTTPS, CORS allowlist Backend и его доступность.'); }
    if(version!==sessionVersion)throw new Error('session_changed');
    let data; try{data=await response.json();}catch(_){throw new Error('API не найден. Проверьте адрес Backend в js/config.js: он должен отличаться от адреса Pages при раздельном размещении.');}
    if(version!==sessionVersion)throw new Error('session_changed');
    if(!response.ok) {
      if(response.status===401){adminToken='';if(!isLoggingIn){window.tgLogout();el('crm-login-error').textContent='Сессия завершена. Войдите снова.';}}
      throw Object.assign(new Error(data.error || 'Ошибка сервера'),{code:data.code,details:data,status:response.status});
    } return data;
  }
  window.crmApi=api;
  window.crmUser=null;window.crmStaff=[];
  const newStaffCredentials=new Map();
  window.crmSaved=async function(button){if(!button)return;const modal=button.closest('.modal'),wasInert=modal?.inert;if(modal)modal.inert=true;button.classList.add('save-confirmed');await new Promise(resolve=>setTimeout(resolve,700));button.classList.remove('save-confirmed');if(modal)modal.inert=!!wasInert;};
  const roleDefaults={administrator:new Set(['name','phone','admin','stage','nospam','inclinic']),curator:new Set(['name','phone','admin','doctor','stage','plan','bonuses','nospam','note']),manager:new Set(['name','phone','age','gender','channel','admin','doctor','stage','bonuses','nps','nospam','inclinic','plan','note'])};
  window.crmFieldAllowed=key=>{const u=window.crmUser;if(!u)return false;if(u.role==='administrator'&&['plan','bonuses'].includes(key))return false;return typeof u.preferences?.[key]==='boolean'?u.preferences[key]:!!roleDefaults[u.role]?.has(key);};
  window.crmUpdateUser=function(user){if(!user)return;const old=window.crmUser;if(old?.id===user.id && (old.cardDisplay?.revision||0)>(user.cardDisplay?.revision||0))user={...user,cardDisplay:old.cardDisplay};window.crmSetUser(old?.id===user.id&&old.restrictedMode?{...user,restrictedMode:true}:user);};
  window.crmCardFieldVisible=function(key,reference,visibility,defaultVisible){const u=window.crmUser;if(!u||u.role==='administrator'&&['plan','bonuses'].includes(key))return false;const personal=u.cardDisplay?.overrides?.[reference]?.[key],global=u.cardDisplay?.defaults?.[key];if(typeof personal==='boolean')return personal;if(typeof global==='boolean')return global;return window.crmFieldAllowed(key)&&(typeof visibility?.[key]==='boolean'?visibility[key]:defaultVisible);};
  window.crmFillStaff=function(select,selected=''){select.replaceChildren(new Option('Не назначен',''));const eligible=window.crmStaff.filter(u=>u.active&&(!window.crmUser?.restrictedMode||u.role!=='manager'));eligible.forEach(u=>select.add(new Option(u.name,u.id)));if(selected&&!eligible.some(u=>u.id===selected))select.add(new Option('Недоступный сотрудник',selected));select.value=selected;};
  async function authPost(url,data){
    let response;
    try{response=await fetch(window.crmApiUrl(url),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});}
    catch(_){throw Error('Сервер недоступен. Проверьте js/config.js, HTTPS, CORS allowlist Backend и его доступность.');}
    let value;try{value=await response.json();}catch(_){throw Error('API не найден. Проверьте адрес Backend в js/config.js.');}
    if(!response.ok)throw Error(value.error||'Ошибка входа');return value;
  }
  let needsBootstrap=false,canRegister=false,registering=false,legacyClinicName='',clinicNameRequired=false;
  function renderLoginMode(){
    const registration=canRegister&&!needsBootstrap&&registering;
    el('bootstrap-key-wrap').style.display=needsBootstrap?'':'none';el('bootstrap-name-wrap').style.display=needsBootstrap||registration?'':'none';el('registration-clinic-wrap').style.display=registration?'':'none';el('legacy-clinic-wrap').style.display=!needsBootstrap&&!registration&&(legacyClinicName||clinicNameRequired)?'':'none';
    el('crm-register-toggle').hidden=!canRegister||needsBootstrap;el('crm-register-toggle').textContent=registration?'Уже есть доступ':'Регистрация клиники';
    el('tg-login-title').textContent=needsBootstrap?'Создать управляющего':registration?'Регистрация клиники':'Вход в CRM';
    el('login-hint').textContent=needsBootstrap?'Один раз укажите ADMIN_TOKEN и создайте личный логин и пароль (от 8 символов).':registration?'Создайте клинику и учётную запись управляющего.':'Войдите под личной учётной записью.';
    el('crm-login-submit').textContent=needsBootstrap||registration?'Создать и войти':'Войти';el('crm-login-password').autocomplete=registration||needsBootstrap?'new-password':'current-password';
  }
  async function setupLogin(){try{const r=await fetch(window.crmApiUrl('/api/auth/status')),v=await r.json();needsBootstrap=!v.configured;canRegister=v.registrationAvailable===true;clinicNameRequired=v.clinicNameRequired===true;legacyClinicName=typeof v.legacyClinicName==='string'?v.legacyClinicName:'';if(legacyClinicName&&!el('crm-login-clinic').value)el('crm-login-clinic').value=legacyClinicName;if(!canRegister)registering=false;renderLoginMode();}catch(_){el('crm-login-error').textContent='Backend недоступен. Проверьте js/config.js, HTTPS и CORS-настройки.';}}
  window.crmToggleRegistration=function(){if(!canRegister||needsBootstrap||isLoggingIn)return;registering=!registering;el('crm-login-password').value='';el('crm-login-error').textContent='';renderLoginMode();};
  window.crmSetUser=function(user){window.crmUser=user;document.querySelector('.user-name').textContent=user?.name||'CRM';document.querySelector('.user-role').textContent=({administrator:'Администратор',curator:'Куратор',manager:'Управляющий'})[user?.role]||'';el('crm-user-avatar').textContent=Array.from((user?.name||'').trim())[0]?.toLocaleUpperCase('ru-RU')||'?';el('crm-user-toggle').hidden=!user;el('crm-session-btn').style.display=user?'none':'';if(!user){closeUserMenu();newStaffCredentials.clear();}el('crm-assistant-btn').style.display=user?'':'none';el('crm-staff-btn').style.display=user?.role==='manager'?'':'none';el('crm-ai-btn').style.display=user?.role==='manager'?'':'none';el('crm-integrations-btn').style.display=user?.role==='manager'?'':'none';if(!user)window.crmIntegrationsReset?.();document.querySelectorAll('#pf-plan,#pf-bonuses,#tg-pf-plan,#tg-pf-bonuses').forEach(e=>e.closest('.form-field').style.display=user?.role==='administrator'?'none':'');};

  window.getTelegramPatientOptions=()=>telegramItems.map(c=>({id:c.channelReference||(c.channel==='telegram'||!c.channel?'tg_'+c.id:c.id),name:c.name,channel:c.channel||'telegram'}));
  const channelLabels={telegram:'Telegram',vk:'VK',whatsapp:'WhatsApp',gmail:'Gmail',mailru:'Mail.ru'};
  const channelIcons={telegram:'✈️',vk:'Ⓥ',whatsapp:'☏',gmail:'✉️',mailru:'✉️'};
  const channelLabel=channel=>channelLabels[channel]||'Канал';
  function status(message) { el('tg-status').textContent=message; }
  async function refreshChannelStatus(){
    const box=el('crm-channel-status');if(!adminToken){box.hidden=true;box.textContent='';return;}
    try{const data=await api('/api/channels');const summary=data.items.map(item=>(item.id==='telegram'?item.transport==='user-account'?'Telegram (аккаунт)':'Telegram':channelLabel(item.id))+': '+(!item.configured?'не настроен':!item.enabled?'выключен':item.health==='attention'?'требует проверки':item.health==='ready'?'на связи':item.health==='unknown'?'статус не проверен':'параметры заданы')).join(' · ');box.textContent=summary+'\nАвтоответ ИИ: '+'постоянно включён в логике; ответы требуют настроенного ИИ и готового канала';box.hidden=false;}
    catch(e){if(e.message==='session_changed')return;box.hidden=true;}
  }
  window.crmRefreshChannelStatus=refreshChannelStatus;
  function updateButtons() { el('tg-send-btn').disabled=!currentChat || !patientLoaded || isSending || isResuming;el('tg-resume').disabled=!currentChat || !patientLoaded || isSending || isResuming;el('tg-patient-edit').disabled=!currentChat || !patientLoaded;el('tg-patient-view').disabled=!currentChat || !patientLoaded; }
  function setRestoreBusy(busy){document.body.setAttribute('aria-busy',String(busy));document.querySelectorAll('header.app-header,.main-wrap,.modal-bg:not(#crm-restore-modal)').forEach(node=>{if(busy)node.setAttribute('inert','');else node.removeAttribute('inert');});}
  function showLogin() {setRestoreBusy(false);registering=false;el('crm-restore-modal').classList.remove('open');el('crm-login-error').textContent='';el('tg-login-modal').classList.add('open');setupLogin();setTimeout(()=>el('crm-login-username').focus(),30);}
  function closeUserMenu(){el('crm-user-menu').hidden=true;el('crm-user-toggle').setAttribute('aria-expanded','false');}
  window.crmToggleUserMenu=function(){if(!adminToken||!window.crmUser)return;const menu=el('crm-user-menu');menu.hidden=!menu.hidden;el('crm-user-toggle').setAttribute('aria-expanded',String(!menu.hidden));};
  document.addEventListener('click',event=>{if(!el('crm-user-account').contains(event.target))closeUserMenu();});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!el('crm-user-menu').hidden){closeUserMenu();el('crm-user-toggle').focus();}});
  window.crmSessionAction = function() { if(adminToken) window.tgLogout(); else showLogin(); };
  window.openTelegramView = function() { showView('comms'); if(!adminToken)showLogin();else tgRefresh(); };
  // A public demo can be opened without a token; server-side chats remain inaccessible.
  window.closeTelegramLogin = function(){if(isLoggingIn)window.tgLogout();el('tg-admin-token').value='';el('tg-login-modal').classList.remove('open');showView('comms');};
  function showInbox(items) {
    telegramItems=items.slice().sort((a,b)=>(a.mode==='waiting'?0:1)-(b.mode==='waiting'?0:1));
    const waiting=telegramItems.filter(c=>c.mode==='waiting').length;
    el('tg-alert-count').textContent=String(waiting);el('tg-alert-count').style.display=waiting?'inline-flex':'none';
    renderInbox();
  }
  window.getTelegramInboxCount = () => telegramItems.length;
  window.tgHasSelectedChat = () => Boolean(currentChat);
  window.crmSelectedChat=()=>currentChat&&patientLoaded?{id:currentChat,name:el('tg-chat-name').textContent,channel:selectedChannel}:null;
  window.renderTelegramInboxItems = function(list) {
    telegramItems.forEach(c=>{
      const item=document.createElement('div');item.className='sidebar-item'+(c.id===currentChat?' active':'');item.dataset.source=c.channel||'telegram';
      const row=document.createElement('div');row.className='sidebar-item-row';row.append(text('div',channelIcons[c.channel||'telegram']||'💬','ch-icon'));
      const box=document.createElement('div');box.className='ch-body';const top=document.createElement('div');top.className='ch-top';top.append(text('div',c.name,'ch-name'),text('span',channelLabel(c.channel||'telegram'),'ch-time'));box.append(top);
      if(c.mode==='waiting')box.append(text('div','🚩 Нужен человек','ch-preview'));else if(c.mode==='assigned')box.append(text('div','У сотрудника','ch-preview'));
      box.append(text('div',c.preview,'ch-preview'));row.append(box);item.append(row);
      item.onclick=()=>tgSelect(c.id);list.append(item);
    });
  };
  window.tgLogin = async function(){
    if(isLoggingIn)return;
    const supplied={login:el('crm-login-username').value.trim(),password:el('crm-login-password').value,name:el('crm-login-name').value.trim(),setupToken:el('tg-admin-token').value,organizationName:el('crm-register-clinic').value.trim(),clinicName:el('crm-login-clinic').value.trim()};el('crm-login-password').value='';el('tg-admin-token').value='';
    if(!supplied.login||!supplied.password){el('crm-login-error').textContent='Введите логин и пароль.';return;}
    if(!needsBootstrap&&!registering&&(legacyClinicName||clinicNameRequired)&&!supplied.clinicName){el('crm-login-error').textContent='Укажите название клиники.';return;}
    if(registering&&(!supplied.organizationName||!supplied.name)){el('crm-login-error').textContent='Укажите название клиники и ФИО управляющего.';return;}
    isLoggingIn=true;el('crm-login-submit').disabled=true;el('crm-login-error').textContent='';
    const version=++sessionVersion;
    try {
      const payload=needsBootstrap?{login:supplied.login,password:supplied.password,name:supplied.name,setupToken:supplied.setupToken}:registering?{login:supplied.login,password:supplied.password,name:supplied.name,organizationName:supplied.organizationName}:{login:supplied.login,password:supplied.password,...(legacyClinicName||clinicNameRequired?{clinicName:supplied.clinicName}:{})};
      const auth=await authPost(needsBootstrap?'/api/auth/bootstrap':registering?'/api/auth/register':'/api/auth/login',payload);if(version!==sessionVersion)return;adminToken=auth.token;window.crmSetUser(auth.user);
      const restricted=auth.user?.restrictedMode&&['manager','operator'].includes(auth.user.role);
      if(restricted){await window.crmRestricted.start(auth.user);if(version!==sessionVersion)return;}
      else {await refreshChannelStatus();if(version!==sessionVersion)return;const data=await api('/api/telegram/conversations');if(version!==sessionVersion)return;await window.crmRefreshManual();if(version!==sessionVersion)return;status('');showInbox(data.items);window.crmUiState?.startFresh();if(!poller)poller=setInterval(()=>{if(adminToken){tgRefresh(true);refreshChannelStatus();window.crmRefreshManual().catch(()=>{});}},10000);}
      if(!writeSession(adminToken))toast('Браузер не разрешает сохранить вход для обновления страницы.');el('tg-login-modal').classList.remove('open');
    } catch(e) {
      if(version===sessionVersion){window.crmRestricted?.stop();if(adminToken)try{fetch(window.crmApiUrl('/api/auth/logout'),{method:'POST',headers:{Authorization:'Bearer '+adminToken}}).catch(()=>{});}catch(_){}adminToken='';writeSession('');window.crmSetUser(null);window.crmClearManual();el('crm-login-error').textContent=e.message;setupLogin();}
    } finally {if(version===sessionVersion){isLoggingIn=false;el('crm-login-submit').disabled=false;}}
  };
  window.tgShowDemo = function(){
    currentChat=null;patientLoaded=false;selectedPatientReference='';selectedChannel='telegram';++patientRevision;++loadSequence;selectedChatName='';resetSummary();window.tgClosePatient();window.tgClosePatientView();el('tg-linked-tasks').replaceChildren();el('tg-possible-duplicates').replaceChildren();renderTgPatient(null);el('demo-patient-col').style.display='none';el('comms-empty').style.display='';el('tg-patient-col').style.display='none';updateButtons();
  };
  window.tgLogout = function(){
    window.crmRestricted?.stop();if(adminToken)try{fetch(window.crmApiUrl('/api/auth/logout'),{method:'POST',headers:{Authorization:'Bearer '+adminToken}}).catch(()=>{});}catch(_){}++sessionVersion;adminToken='';writeSession('');window.crmUiState?.clear();staffPending=null;isLoggingIn=false;el('crm-login-submit').disabled=false;window.crmSetUser(null);window.crmAiReset?.();window.crmAssistantReset?.();window.crmCloseStaff?.();window.crmStaff=[];window.crmClearManual();window.tgShowDemo();el('tg-input').value='';el('tg-messages').replaceChildren();
    telegramItems=[];el('tg-chat-name').textContent='Выберите диалог';el('tg-alert-count').style.display='none';
    el('tg-handoff-status').textContent='Выберите чат';el('tg-handoff-reason').textContent='';el('tg-handoff-summary').textContent='';
    el('tg-take').style.display='none';el('tg-resume').style.display='none';el('crm-session-btn').textContent='Войти';
    if(poller){clearInterval(poller);poller=null;}el('crm-channel-status').hidden=true;el('crm-channel-status').textContent='';renderInbox();showView('comms');showLogin();
  };
  window.tgRefresh = async function(silent=false){
    if(!adminToken)return;
    try {
      const data=await api('/api/telegram/conversations');showInbox(data.items);
      if(currentChat)await tgLoadMessages();
    }catch(e){if(e.message==='session_changed')return;if(!adminToken){window.tgLogout();el('crm-login-error').textContent='Сессия завершена. Войдите снова.';return;}if(!silent){status(e.message);toast(e.message);}}
  };
  // Summaries are provisional and use the separate, permission-checked assistant API.
  let summarySeq=0,summaryKey='',summaryTimer=null,summaryLast=null;
  function resetSummary(){++summarySeq;clearTimeout(summaryTimer);summaryTimer=null;summaryKey='';summaryLast=null;el('tg-summary-retry').style.display='none';}
  function scheduleSummary(chat,messages,fallback){
    const key=JSON.stringify(messages);if(chat===summaryLast?.chat&&key===summaryKey)return;
    clearTimeout(summaryTimer);const seq=++summarySeq;summaryKey=key;summaryLast={chat,messages,fallback};el('tg-summary-retry').style.display='none';
    if(!messages.length){el('tg-handoff-summary').textContent='Сообщений пока нет.';return;}
    el('tg-handoff-summary').textContent='ИИ готовит краткое содержание…';
    summaryTimer=setTimeout(async()=>{
      if(seq!==summarySeq||chat!==currentChat||!adminToken)return;
      try{const result=await api('/api/assistant/command','POST',{text:'Кратко перескажи переписку',chatId:chat});if(seq!==summarySeq||chat!==currentChat)return;
        if(result.type!=='summary')throw Error('Пересказ не получен.');el('tg-handoff-summary').textContent=result.summary+(result.truncated?'\n\nИстория сокращена; проверьте переписку.':'');
      }catch(e){if(seq!==summarySeq||chat!==currentChat||e.message==='session_changed')return;el('tg-handoff-summary').textContent='Не удалось получить пересказ ИИ. Проверьте переписку.'+(fallback?'\n\nПоследний сохранённый контекст (не пересказ): '+fallback:'');el('tg-summary-retry').style.display='';}
    },1200);
  }
  window.tgRetrySummary=()=>{if(summaryLast&&summaryLast.chat===currentChat){const last=summaryLast;summaryKey='';scheduleSummary(last.chat,last.messages,last.fallback);}};
  window.tgSelect = async function(id){window.tgClosePatient();window.tgClosePatientView();resetSummary();currentChat=id;patientLoaded=false;++patientRevision;++loadSequence;selectedChatName='';selectedAssigneeId='';selectedPatientReference='';selectedChannel='telegram';el('tg-possible-duplicates').replaceChildren();el('tg-linked-tasks').replaceChildren();renderTgPatient(null);el('tg-chat-name').textContent='Загрузка диалога…';el('tg-messages').replaceChildren();el('tg-handoff-status').textContent='Загрузка…';el('tg-handoff-reason').textContent='';el('tg-handoff-summary').textContent='';el('tg-take').style.display='none';el('tg-resume').style.display='none';el('comms-empty').style.display='none';el('demo-patient-col').style.display='none';el('tg-patient-col').style.display='';el('tg-input').value='';updateButtons();renderInbox();await tgRefresh();};
  async function tgLoadMessages(){
    if(!currentChat)return;const chatId=currentChat, revision=patientRevision, sequence=++loadSequence, data=await api('/api/telegram/conversations/'+encodeURIComponent(chatId));if(chatId!==currentChat || revision!==patientRevision || sequence!==loadSequence)return;
    if(data.user)window.crmUpdateUser(data.user);selectedChatName=data.name||channelLabel(data.channel||'telegram');selectedAssigneeId=data.assigneeUserId||'';selectedChannel=data.channel||'telegram';selectedPatientReference=data.patientReference||data.channelReference||(selectedChannel==='telegram'?'tg_'+data.id:data.id);renderTgPatient(data.patient || null,data.patientSources || {},data.patientVersion || 0,data.patientVisibility || {});renderChatDetails(data);window.crmFillStaff(el('tg-assignee-user'),data.assigneeUserId||'');patientLoaded=true;updateButtons();const labels={ai:data.aiConfigured&&data.channelConfigured?'ИИ ведёт диалог':'ИИ ожидает настройки ИИ и канала',waiting:data.waitingAiActive?'🚩 Нужен человек · ИИ отвечает до взятия в работу':'🚩 Нужен человек',assigned:'В работе сотрудника'};el('tg-handoff-status').textContent=labels[data.mode] || 'Неизвестно';el('tg-handoff-reason').textContent=data.handoff?.reason || (data.aiConfigured&&data.channelConfigured ? 'Новые сообщения обрабатывает ИИ.' : 'Автоответ доступен после настройки ИИ и готового канала.');scheduleSummary(chatId,data.messages,data.handoff?.summary||'');el('tg-take').style.display=data.mode==='waiting'?'':'none';el('tg-resume').style.display=data.mode==='assigned'&&data.autoEnabled&&data.aiConfigured&&data.channelConfigured?'':'none';const feed=el('tg-messages'); const nearBottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight < 80;feed.replaceChildren();
    data.messages.forEach(m=>{
      const item=document.createElement('div');item.className='hist-item'; const top=document.createElement('div');top.className='hist-top';
      const isAi=m.direction==='out'&&m.author==='ai';const messageChannel=m.channel||selectedChannel,icon=text('span',isAi?'':m.direction==='in'?(channelIcons[messageChannel]||'💬'):'👤','hist-icon');icon.setAttribute('aria-label',m.direction==='in'?'Входящее сообщение · '+channelLabel(messageChannel):isAi?'Сообщение ИИ':m.author==='system'?'Системное сообщение':'Ответ сотрудника');if(isAi){const image=document.createElement('img');image.src='/images/ai-message.png';image.alt='';image.className='tg-ai-message-icon';icon.append(image);}top.append(icon,text('span',new Date(m.at).toLocaleString('ru-RU'),'hist-date'));
      const content=text('div',m.text,'hist-body');content.style.whiteSpace='pre-wrap';item.append(top,content);feed.append(item);
    });if(nearBottom)feed.scrollTop=feed.scrollHeight;
  }
  function renderChatDetails(data){
    const dup=el('tg-possible-duplicates');dup.replaceChildren();if(data.possibleDuplicates?.length){dup.append(text('div','Возможные совпадения по телефону:'));for(const item of data.possibleDuplicates){const b=text('button',(channelLabels[item.kind]?channelLabel(item.kind)+' · ':'Карточка · ')+(item.name||'Без имени'),'badge');b.type='button';b.onclick=()=>window.crmOpenPatientRef(item.id);dup.append(b);}}
    window.crmRenderRelatedTasks?.('tg-linked-tasks',data.patientReference||data.channelReference||(data.channel==='telegram'?'tg_'+data.id:data.id));
  }
  window.tgTaskForChat=()=>{if(currentChat&&patientLoaded)window.crmTaskForReference(selectedPatientReference||'tg_'+currentChat);};
  window.tgAssign=async function(){if(!currentChat||!patientLoaded)return;const chat=currentChat,value=el('tg-assignee-user').value;try{await api('/api/telegram/conversations/'+encodeURIComponent(chat)+'/assign','POST',{assigneeUserId:value});if(chat===currentChat){selectedAssigneeId=value;renderTgPatient(selectedPatient,selectedSources,selectedPatientVersion,selectedVisibility);toast('Ответственный сохранён');}}catch(e){toast(e.message);await tgRefresh(true);}};
  window.tgTake = async function(){
    if(!currentChat || !patientLoaded)return;try{await api('/api/telegram/conversations/'+encodeURIComponent(currentChat)+'/take','POST',{});status('Диалог '+channelLabel(selectedChannel)+' в работе сотрудника. ИИ поставлен на паузу.');await tgRefresh(true);}catch(e){status(e.message);toast(e.message);}
  };
  window.tgResume = async function(){
    if(!currentChat){toast('Сначала выберите диалог');return;}if(!patientLoaded || isResuming || isSending)return;
    const chat=currentChat;isResuming=true;updateButtons();
    try{await api('/api/telegram/conversations/'+encodeURIComponent(chat)+'/resume','POST',{});if(chat===currentChat)status('Диалог передан ИИ. Автоответы доступны при настроенном ИИ и включённом, готовом канале.');await tgRefresh(true);}
    catch(e){if(e.message!=='session_changed'){if(chat===currentChat)status(e.message);toast(e.message);}}
    finally{isResuming=false;updateButtons();}
  };
  let selectedPatient=null, selectedSources={}, selectedVisibility={}, selectedPatientVersion=0, patientEditSeq=0, patientEditChat=null, patientEditVersion=0, patientEditAssignee='', patientEditAdmin='', isSavingPatient=false;
  const tgVisibilityFields=['phone','age','gender','admin','doctor','stage','bonuses','nospam','plan','note'];
  const tgDefaultHidden=new Set(['gender','channel','nps','inclinic','note']);
  function tgVisible(key,visibility){return window.crmCardFieldVisible(key,selectedPatientReference||'tg_'+currentChat,visibility,!tgDefaultHidden.has(key));}
  function renderTgPatient(patient,sources={},version=0,visibility={}) {
    selectedPatient=patient;selectedSources=sources;selectedPatientVersion=version;selectedVisibility=visibility;
    el('tg-chat-name').textContent=patient?.name||selectedChatName||'Выберите диалог';
    for(const [key,empty] of [['phone','Не указан'],['admin','Не указан'],['doctor','Не указан']]){const assignee=key==='admin' && selectedAssigneeId?window.crmStaff.find(u=>u.id===selectedAssigneeId):null;el('tg-patient-'+key).textContent=(key==='admin' && selectedAssigneeId ? (assignee?.active ? assignee.name : 'Неактивный сотрудник') : patient?.[key]) || empty;el('tg-patient-'+key).closest('.profile-row').style.display=tgVisible(key,visibility)?'':'none';}
    const stageLabels={1:'Первичный приём',2:'Продажа плана лечения',3:'Лечение',4:'Профосмотр',5:'Потенциальный клиент'};
    const values={age:patient?.age||'Не указан',gender:({male:'Мужской',female:'Женский'}[patient?.gender]||'Не указан'),stage:stageLabels[patient?.stageNum]||'Не указан',bonuses:patient?.bonuses==null?'Не указаны':String(patient.bonuses)+' ₽',nospam:'Отказ от рассылок',plan:patient?.plan||'Не указан',note:patient?.note||'Не указана'};
    for(const [key,value] of Object.entries(values)){const present=key==='age'?!!patient?.age:key==='bonuses'?patient?.bonuses!=null:key==='nospam'?!!patient?.noSpam:true;el('tg-patient-'+key).textContent=value;el('tg-patient-'+key).closest('.profile-row').style.display=tgVisible(key,visibility)&&present?'':'none';}
    const stage=Number(patient?.stageNum),validStage=Number.isInteger(stage)&&stage>=1&&stage<=5;el('tg-stage-number').textContent=validStage?stage+' · ':'';el('tg-stage-count').textContent=validStage?stage+' из 5':'';el('tg-stage-indicator').style.display=validStage?'':'none';el('tg-stage-fill').style.width=validStage?(stage*20)+'%':'0%';
    document.querySelector('.tg-header-fields .form-field[data-tg-field="admin"]').style.display=tgVisible('admin',visibility)?'':'none';
    if(el('tg-patient-view-modal').classList.contains('open'))renderTgPatientView();
    for(const key of ['name','phone']) {
      el('tg-patient-'+key+'-source').style.display=tgVisible(key,visibility)?'':'none';
      const source=selectedSources[key]?.source;
      el('tg-patient-'+key+'-source').textContent=!patient?.[key] ? '' : source==='telegram' ? 'Из Telegram · не проверено' : source==='staff' ? 'Указано сотрудником' : 'Источник не указан';
    }
  }
  function renderTgPatientView(){
    const fields=el('tg-patient-view-fields'),p=selectedPatient||{},visibility=selectedVisibility;fields.replaceChildren();
    const add=(key,label,value)=>{if(key!=='name'&&!tgVisible(key,visibility))return;const row=text('div','','profile-row');row.append(text('span',label,'label'),text('span',value==null||value===''?'Не указано':String(value),'value'));fields.append(row);};
    add('name','ФИО',p.name||selectedChatName||'Не указано');add('phone','Телефон',p.phone);add('age','Возраст',p.age);add('gender','Пол',({male:'Мужской',female:'Женский'}[p.gender]||''));
    const assignee=selectedAssigneeId?window.crmStaff.find(u=>u.id===selectedAssigneeId):null;add('admin','Ответственный',selectedAssigneeId?(assignee?.active?assignee.name:'Неактивный сотрудник'):p.admin);add('doctor','Врач',p.doctor);
    add('stage','Этап',({1:'1 · Первичный приём',2:'2 · Продажа плана лечения',3:'3 · Лечение',4:'4 · Профосмотр',5:'5 · Потенциальный клиент'}[p.stageNum]||''));
    if(window.crmUser?.role!=='administrator'){add('bonuses','Бонусы',p.bonuses==null?'':p.bonuses+' ₽');add('plan','План лечения',p.plan);}
    add('nospam','Отказ от рассылок',p.noSpam?'Да':'Нет');add('note','Заметка',p.note);
  }
  window.tgViewPatient=function(){if(!currentChat||!patientLoaded||el('tg-patient-view').disabled)return;renderTgPatientView();el('tg-patient-view-modal').classList.add('open');el('tg-patient-view-modal').querySelector('.modal').focus();};
  window.tgClosePatientView=function(returnFocus=false){const modal=el('tg-patient-view-modal'),wasOpen=modal.classList.contains('open');modal.classList.remove('open');el('tg-patient-view-fields').replaceChildren();if(wasOpen&&returnFocus&&!el('tg-patient-view').disabled)el('tg-patient-view').focus();};
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&el('tg-patient-view-modal').classList.contains('open')){event.preventDefault();window.tgClosePatientView(true);}});
  window.tgEditPatient=function(){
    if(!currentChat || el('tg-patient-edit').disabled || isSavingPatient)return;
    window.tgClosePatientView();++patientEditSeq;patientEditChat=currentChat;patientEditVersion=selectedPatientVersion;patientEditAssignee=selectedAssigneeId;patientEditAdmin=selectedPatient?.admin||'';
    for(const key of ['name','phone','doctor','age','gender','plan','note'])el('tg-pf-'+key).value=selectedPatient?.[key] ?? '';
    el('tg-pf-stage').value=selectedPatient?.stageNum==null?'':String(selectedPatient.stageNum);
    for(const key of ['bonuses'])el('tg-pf-'+key).value=selectedPatient?.[key] == null?'':String(selectedPatient[key]);
    el('tg-pf-nospam').checked=!!selectedPatient?.noSpam;
    window.crmFillStaff(el('tg-pf-assignee'),patientEditAssignee);
    for(const key of tgVisibilityFields)el('tg-pf-show-'+key).checked=tgVisible(key,selectedVisibility);el('tg-pf-apply-all').checked=false;
    el('tg-patient-error').textContent='';el('tg-patient-duplicates').replaceChildren();el('tg-patient-modal').classList.add('open');el('tg-pf-name').focus();
  };
  window.tgClosePatient=function(){++patientEditSeq;patientEditChat=null;el('tg-patient-duplicates').replaceChildren();el('tg-patient-modal').classList.remove('open');};
  window.tgSavePatient=async function(acknowledgedDuplicates=[],triggerButton=el('tg-patient-save')){
    if(!patientEditChat || patientEditChat!==currentChat || isSavingPatient)return;
    const editSeq=patientEditSeq,chat=patientEditChat, payload={expectedVersion:patientEditVersion,assigneeUserId:el('tg-pf-assignee').value,expectedAssigneeUserId:patientEditAssignee,personalVisibility:{all:el('tg-pf-apply-all').checked,values:{}},acknowledgedDuplicates,extra:{}};
    for(const key of ['name','phone','doctor'])payload[key]=el('tg-pf-'+key).value.trim();payload.admin=patientEditAdmin;
    for(const key of tgVisibilityFields)if(!(window.crmUser?.role==='administrator'&&['plan','bonuses'].includes(key)))payload.personalVisibility.values[key]=el('tg-pf-show-'+key).checked;
    for(const key of ['age','gender','note'])payload.extra[key]=el('tg-pf-'+key).value.trim();
    payload.extra.stageNum=el('tg-pf-stage').value?Number(el('tg-pf-stage').value):null;payload.extra.noSpam=el('tg-pf-nospam').checked;
    if(window.crmUser?.role!=='administrator'){payload.extra.plan=el('tg-pf-plan').value.trim();payload.extra.bonuses=el('tg-pf-bonuses').value?Number(el('tg-pf-bonuses').value):null;}
    isSavingPatient=true;el('tg-patient-save').disabled=true;el('tg-patient-error').textContent='';
    try{
      const result=await api('/api/telegram/conversations/'+encodeURIComponent(chat)+'/patient','POST',payload);
      if(chat===currentChat && patientEditChat===chat && editSeq===patientEditSeq){if(!result.personalVisibilityApplied){el('tg-patient-error').textContent='Карточка сохранена, но настройки отображения не применены. Дождитесь окончания обновления сайта и откройте карточку заново.';await tgRefresh(true);return;}window.crmUpdateUser(result.user);++patientRevision;selectedAssigneeId=result.assigneeUserId||'';window.crmFillStaff(el('tg-assignee-user'),selectedAssigneeId);renderTgPatient(result.patient,result.patientSources,result.patientVersion,result.patientVisibility || {});await window.crmSaved(triggerButton);if(chat!==currentChat||patientEditChat!==chat||editSeq!==patientEditSeq)return;window.tgClosePatient();toast('Карточка сохранена');}
    }catch(e){if(e.message!=='session_changed' && chat===currentChat && patientEditChat===chat){el('tg-patient-error').textContent=e.message;if(e.code==='possible_duplicate'){const reviewed=payload.phone;window.crmShowDuplicates('tg-patient-duplicates',e.details.matches,(ids,button)=>{if(el('tg-pf-phone').value.trim()!==reviewed){el('tg-patient-error').textContent='Телефон изменён. Проверьте совпадения заново.';el('tg-patient-duplicates').replaceChildren();return;}window.tgSavePatient(ids,button);});}if(e.message.startsWith('Карточка изменилась'))await tgRefresh(true);}}
    finally{isSavingPatient=false;el('tg-patient-save').disabled=false;}
  };
  window.tgSend = async function(){
    if(!currentChat){toast('Сначала выберите диалог');return;}if(!patientLoaded || isSending || isResuming)return;
    const input=el('tg-input'), original=input.value, message=original.trim();if(!message){toast('Введите сообщение');return;}
    const chat=currentChat;
    let requestId;try{requestId=uniqueRequestId();}catch(e){status(e.message);toast(e.message);return;}
    isSending=true;updateButtons();
    try{
      await api('/api/telegram/conversations/'+encodeURIComponent(chat)+'/send','POST',{text:message,requestId});
      if(chat===currentChat){if(input.value===original)input.value='';window.crmUiState?.capture();status('Сообщение отправлено через '+channelLabel(selectedChannel)+'.');}
      await tgRefresh(true);
    } catch(e){if(e.message!=='session_changed'){if(chat===currentChat)status(e.message);toast(e.message);}}
    finally{isSending=false;updateButtons();}
  };
  window.crmCaptureTelegramUi=()=>({selected:currentChat,composer:currentChat?el('tg-input').value:'',patientView:el('tg-patient-view-modal').classList.contains('open'),patient:patientEditChat&&el('tg-patient-modal').classList.contains('open')?{chat:patientEditChat,version:patientEditVersion,assignee:patientEditAssignee,admin:patientEditAdmin,fields:window.crmUiState.fields('tg-patient-modal')}:null});
  window.crmRestoreTelegramUi=async function(saved){if(!saved?.selected)return true;if(!/^(?:-?\d{1,20}|(?:vk|wa)_-?\d{1,20}|(?:gmail|mailru)_[a-f0-9]{32})$/.test(saved.selected))return false;await window.tgSelect(saved.selected);if(currentChat!==saved.selected||!patientLoaded)return false;el('tg-input').value=typeof saved.composer==='string'?saved.composer:'';if(saved.patient){const p=saved.patient;if(p.chat!==currentChat)return false;window.tgEditPatient();const changed=patientEditVersion!==p.version||patientEditAssignee!==p.assignee;patientEditVersion=p.version;patientEditAssignee=p.assignee;patientEditAdmin=p.admin;window.crmUiState.apply('tg-patient-modal',p.fields);if(changed)el('tg-patient-error').textContent='Карточка изменилась после открытия черновика. Скопируйте свои изменения и откройте карточку заново.';}else if(saved.patientView)window.tgViewPatient();return true;};
  window.crmRestoreSession=async function(){
    if(isLoggingIn)return;const token=readSession();if(!/^[a-zA-Z0-9_-]{43}$/.test(token)){writeSession('');window.crmUiState?.clear();showLogin();return;}
    isLoggingIn=true;const version=++sessionVersion;adminToken=token;el('tg-login-modal').classList.remove('open');el('crm-restore-modal').classList.remove('open');el('crm-restore-actions').hidden=true;setRestoreBusy(true);
    try{const user=await api('/api/auth/me');if(version!==sessionVersion)return;window.crmSetUser(user);const restricted=user.restrictedMode&&['manager','operator'].includes(user.role);
      if(restricted){await window.crmRestricted.start(user);if(version!==sessionVersion)return;}
      else {await refreshChannelStatus();if(version!==sessionVersion)return;const data=await api('/api/telegram/conversations');if(version!==sessionVersion)return;await window.crmRefreshManual();if(version!==sessionVersion)return;status('');showInbox(data.items);await window.crmUiState?.restore();if(version!==sessionVersion)return;if(!poller)poller=setInterval(()=>{if(adminToken){tgRefresh(true);refreshChannelStatus();window.crmRefreshManual().catch(()=>{});}},10000);}
      setRestoreBusy(false);el('crm-restore-modal').classList.remove('open');
    }catch(e){if(version!==sessionVersion)return;window.crmRestricted?.stop();adminToken='';window.crmSetUser(null);window.crmClearManual();window.tgShowDemo();
      if(e.status===401){writeSession('');window.crmUiState?.clear();showLogin();el('crm-login-error').textContent='Сессия завершена. Войдите снова.';}
      else{setRestoreBusy(false);el('crm-restore-modal').classList.add('open');el('crm-restore-title').textContent='Не удалось восстановить вход';el('crm-restore-message').textContent='Не удалось проверить сессию. Попробуйте ещё раз — повторно вводить пароль не нужно.';el('crm-restore-actions').hidden=false;}
    }finally{if(version===sessionVersion)isLoggingIn=false;}
  };
  window.crmForgetSession=function(){if(!adminToken)adminToken=readSession();window.tgLogout();};
  const roleLabel={administrator:'Администратор',curator:'Куратор',manager:'Управляющий'};
  const staffDrafts=new Map();let staffSaved=false,staffPending=null,staffWindowVersion=0,staffLoadSequence=0,auditSequence=0,staffVaultReady=false,staffHashOnly=false;
  function lockStaffPending(locked){el('crm-staff-list').inert=locked;el('staff-name').disabled=locked;el('staff-role').disabled=locked;el('staff-download').disabled=locked;}
  function secureHex(bytes){if(!window.crypto?.getRandomValues)throw Error('Для создания сотрудника откройте сайт по HTTPS.');const out=new Uint8Array(bytes);window.crypto.getRandomValues(out);return Array.from(out,b=>b.toString(16).padStart(2,'0')).join('');}
  window.crmCloseStaff=()=>{++staffWindowVersion;++staffLoadSequence;++auditSequence;el('crm-audit-list').hidden=true;el('crm-audit-list').textContent='';el('crm-audit-toggle').setAttribute('aria-expanded','false');staffDrafts.clear();staffSaved=false;el('staff-save').classList.remove('save-confirmed');lockStaffPending(false);el('crm-staff-list').replaceChildren();el('crm-staff-modal').classList.remove('open');};
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&el('crm-staff-modal').classList.contains('open')&&!el('staff-save').disabled){event.preventDefault();window.crmCloseStaff();el('crm-staff-btn').focus();}});
  window.crmOpenStaff=async function(){
    el('crm-staff-modal').classList.add('open');el('staff-error').textContent='';const version=staffWindowVersion,sequence=++staffLoadSequence;
    try{const data=await api('/api/manage/staff');if(version!==staffWindowVersion||sequence!==staffLoadSequence||!el('crm-staff-modal').classList.contains('open'))return;staffVaultReady=!!data.vaultReady;staffHashOnly=data.hashOnlyPasswords===true;const box=el('crm-staff-list');box.replaceChildren();
      const existing=new Set(data.users.map(u=>u.id));for(const id of staffDrafts.keys())if(!existing.has(id)){staffDrafts.delete(id);}
      data.users.forEach(user=>{
        let draft=staffDrafts.get(user.id);if(!draft){draft={role:user.role,expectedRole:user.role,password:'',expectedPasswordRevision:user.passwordRevision||null};staffDrafts.set(user.id,draft);}else{if(draft.role===draft.expectedRole){draft.role=user.role;draft.expectedRole=user.role;}if(!draft.password)draft.expectedPasswordRevision=user.passwordRevision||null;}
        const row=document.createElement('div');row.dataset.staffId=user.id;row.className='staff-row';const person=document.createElement('div');person.className='staff-person';person.append(text('span',user.name,'staff-person-name'));row.append(person);
        const role=document.createElement('select');role.setAttribute('aria-label','Роль сотрудника '+user.name);for(const [v,l] of Object.entries(window.crmUser?.restrictedMode?{...roleLabel,operator:'Оператор'}:roleLabel))role.add(new Option(l,v));role.value=draft.role;
        const pass=document.createElement('input');pass.type='password';pass.placeholder='Новый пароль (от 8 символов)';pass.setAttribute('aria-label','Новый пароль сотрудника '+user.name);pass.autocomplete='new-password';pass.style.cssText='width:170px;padding:5px';pass.value=draft.password;
        const unsaved=text('span','Есть несохранённые изменения');unsaved.style.cssText='font-size:12px;color:#b45309';unsaved.setAttribute('role','status');
        const updateDraft=()=>{draft.role=role.value;draft.password=pass.value;unsaved.hidden=!(staffSaved&&(draft.role!==draft.expectedRole||!!draft.password));};role.addEventListener('change',updateDraft);pass.addEventListener('input',updateDraft);updateDraft();
        async function enableUser(clicked){const version=staffWindowVersion;clicked.disabled=true;try{await api('/api/manage/staff/'+user.id,'POST',{active:true});await window.crmSaved(clicked);if(version===staffWindowVersion&&window.crmUser?.role==='manager')await window.crmOpenStaff();}catch(e){el('staff-error').textContent=e.message;}finally{clicked.disabled=false;}}
        const remove=text('button','Удалить','badge');remove.onclick=async()=>{const version=staffWindowVersion;remove.disabled=true;try{await api('/api/manage/staff/'+user.id,'DELETE',{confirmed:true});newStaffCredentials.delete(user.id);staffDrafts.delete(user.id);await window.crmSaved(remove);if(version===staffWindowVersion&&window.crmUser?.role==='manager'){await window.crmOpenStaff();if(!window.crmUser?.restrictedMode)await window.crmRefreshManual();}}catch(e){el('staff-error').textContent=e.message;}finally{remove.disabled=false;}};
        person.append(remove);row.append(role,pass,unsaved);if(!user.active){const enable=text('button','Включить','badge');enable.onclick=()=>enableUser(enable);row.append(enable);}
        const credential=newStaffCredentials.get(user.id);if(user.role==='manager'&&credential&&credential.revision===user.passwordRevision){const download=text('button','Скачать доступ','badge');download.onclick=()=>window.crmDownloadManager(user.id,download);row.append(download);}
        box.append(row);
      });if(staffSaved)el('staff-save').classList.add('save-confirmed');lockStaffPending(!!staffPending);if(staffPending)el('staff-error').textContent='Результат сохранения неизвестен. Нажмите «Сохранить изменения» ещё раз, чтобы проверить его без повторного создания.';
    }catch(e){if(version===staffWindowVersion&&sequence===staffLoadSequence)el('staff-error').textContent=e.message;}
  };
  window.crmCaptureStaffUi=function(){if(!el('crm-staff-modal').classList.contains('open'))return null;return {name:el('staff-name').value,role:el('staff-role').value,auditOpen:!el('crm-audit-list').hidden,drafts:Array.from(staffDrafts,([id,d])=>({id,role:d.role,expectedRole:d.expectedRole})),saved:staffSaved,passwordWasEntered:Array.from(staffDrafts.values()).some(d=>!!d.password)};};
  window.crmRestoreStaffUi=async function(data){await window.crmOpenStaff();if(!window.crmUser||!el('crm-staff-modal').classList.contains('open'))return;if(typeof data.name==='string')el('staff-name').value=data.name;if(roleLabel[data.role])el('staff-role').value=data.role;
    for(const entry of Array.isArray(data.drafts)?data.drafts:[]){const draft=staffDrafts.get(entry.id),row=Array.from(el('crm-staff-list').children).find(x=>x.dataset.staffId===entry.id);if(!draft||!row||!roleLabel[entry.role]||!roleLabel[entry.expectedRole])continue;if(entry.role!==entry.expectedRole){draft.expectedRole=entry.expectedRole;const select=row.querySelector('select');select.value=entry.role;select.dispatchEvent(new Event('change',{bubbles:true}));}}
    if(data.saved===true||(Array.isArray(data.saved)&&data.saved.length)){staffSaved=true;el('staff-save').classList.add('save-confirmed');}
    if(data.passwordWasEntered)el('staff-error').textContent='Незавершённый пароль не восстановлен. Введите его заново.';if(data.auditOpen)await window.crmShowAudit();
  };
  window.crmSaveStaff=async function(){
    const button=el('staff-save');if(button.disabled)return;el('staff-error').textContent='';const session=sessionVersion,version=staffWindowVersion;
    try{
      if(!staffPending){const changes=[];for(const [id,draft] of staffDrafts){const roleChanged=draft.role!==draft.expectedRole;if(!roleChanged&&!draft.password)continue;if(draft.password&&draft.password.length<8)throw Error('Пароль: не менее 8 символов.');if(draft.password&&draft.role!=='manager'&&!staffVaultReady)throw Error('Сначала настройте ключ STAFF_PASSWORD_VAULT_KEY в Render, чтобы пароль сохранялся для Excel.');changes.push({id,...(roleChanged?{role:draft.role,expectedRole:draft.expectedRole}:{}),...(draft.password?{password:draft.password,expectedPasswordRevision:draft.expectedPasswordRevision}: {})});}
        const name=el('staff-name').value.trim(),role=el('staff-role').value;if(name&&role!=='manager'&&!staffVaultReady)throw Error('Сначала настройте ключ STAFF_PASSWORD_VAULT_KEY в Render, чтобы пароль сохранялся для Excel.');
        const create=name?{name,role,login:'staff_'+secureHex(8),password:secureHex(12)}:null;staffPending={requestId:secureHex(16),changes,create};}
      const pending=staffPending;button.disabled=true;const modal=button.closest('.modal');if(modal)modal.inert=true;
      let result;try{result=await api('/api/manage/staff-batch','POST',pending);}finally{if(modal)modal.inert=false;}
      if(session!==sessionVersion)return;staffPending=null;lockStaffPending(false);
      if(result.created&&pending.create)newStaffCredentials.set(result.created.id,{password:pending.create.password,revision:result.created.passwordRevision});
      for(const user of result.updated){const draft=staffDrafts.get(user.id),sent=pending.changes.find(x=>x.id===user.id);if(!draft||!sent)continue;if(sent.password){if(staffHashOnly)newStaffCredentials.set(user.id,{password:sent.password,revision:user.passwordRevision});else newStaffCredentials.delete(user.id);}if(sent.password===draft.password)draft.password='';draft.expectedRole=user.role;draft.expectedPasswordRevision=user.passwordRevision||null;}
      if(pending.create&&el('staff-name').value.trim()===pending.create.name)el('staff-name').value='';
      if(result.selfChanged){window.tgLogout();el('crm-login-error').textContent='Данные учётной записи изменены. Войдите снова.';return;}
      if(version!==staffWindowVersion)return;staffSaved=true;button.classList.add('save-confirmed');await window.crmOpenStaff();if(session===sessionVersion&&version===staffWindowVersion&&!window.crmUser?.restrictedMode)await window.crmRefreshManual();window.crmUiState?.capture();
    }catch(e){if(session===sessionVersion&&version===staffWindowVersion){if(e.status&&e.status<500){staffPending=null;lockStaffPending(false);el('staff-error').textContent=e.message;}else if(staffPending){lockStaffPending(true);el('staff-error').textContent='Результат сохранения неизвестен. Нажмите «Сохранить изменения» ещё раз, чтобы проверить его без повторного создания.';}else el('staff-error').textContent=e.message;}}finally{button.disabled=false;}
  };
  window.crmDownloadManager=async function(id,button){
    if(button.disabled)return;button.disabled=true;el('staff-error').textContent='';
    try{const data=await api('/api/manage/staff'),user=data.users.find(u=>u.id===id),credential=newStaffCredentials.get(id);if(!user||user.role!=='manager'||!credential||credential.revision!==user.passwordRevision)throw Error('Данные больше недоступны.');
      const content='ФИО: '+user.name+'\nЛогин: '+user.login+'\nПароль: '+credential.password+'\n',url=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'})),link=document.createElement('a');link.href=url;link.download='dostup-upravlyayushchego.txt';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){el('staff-error').textContent=e.message;}finally{button.disabled=false;}
  };
  window.crmDownloadStaff=async function(){
    const button=el('staff-download');if(button.disabled)return;button.disabled=true;el('staff-error').textContent='';
    try{const data=await api('/api/manage/staff-credentials');const rows=data.users.map(u=>{const credential=newStaffCredentials.get(u.id);const password=data.hashOnlyPasswords&&credential?.revision===u.passwordRevision?credential.password:u.exportPassword||'';return [u.name,roleLabel[u.role]||(u.role==='operator'?'Оператор':u.role),u.login,password,u.active?'Активен':'Отключён'];});const missing=rows.filter(row=>!row[3]).length;if(missing)el('staff-error').textContent=data.hashOnlyPasswords?'Пароли доступны только до выхода или обновления страницы. Для остальных сотрудников задайте новые.':'Не найдены действующие пароли: '+missing+'. Задайте новые пароли этим сотрудникам.';
      const bytes=window.crmStaffWorkbook(rows),url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'})),link=document.createElement('a');link.href=url;link.download='sotrudniki.xlsx';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){el('staff-error').textContent=e.message;}finally{button.disabled=false;}
  };
  window.crmShowAudit=async function(){const box=el('crm-audit-list'),sequence=++auditSequence;if(!box.hidden){box.hidden=true;box.textContent='';el('crm-audit-toggle').setAttribute('aria-expanded','false');return;}box.hidden=false;box.textContent='Загрузка…';el('crm-audit-toggle').setAttribute('aria-expanded','true');try{const data=await api('/api/manage/audit');if(sequence!==auditSequence||box.hidden)return;box.textContent=data.items.map(x=>new Date(x.at).toLocaleString('ru-RU')+' · '+x.actorName+' · '+({patient_deleted:'удалил карточку',task_detached_after_patient_delete:'отвязал задачу от удалённой карточки',account_created:'создал сотрудника',account_updated:'изменил сотрудника',account_deleted:'удалил сотрудника',staff_credentials_imported:'загрузил пароли сотрудников',staff_credentials_exported:'скачал пароли сотрудников',task_reassigned_deleted_staff:'передал задачу при удалении сотрудника',password_changed:'сменил пароль',preferences_updated:'изменил настройки полей',record_created:'создал запись',record_updated:'изменил запись',automatic_stage_task_created:'создал задачу при смене этапа',telegram_patient_updated:'изменил карточку Telegram',conversation_assigned:'назначил ответственного',conversation_taken:'взял диалог',conversation_resumed:'вернул диалог ИИ',telegram_send_requested:'запросил отправку сообщения',channel_send_requested:'запросил отправку через канал',webhook_setup:'настроил webhook',ai_settings_published:'опубликовал настройки ИИ',ai_settings_restored:'восстановил настройки ИИ',ai_auto_assigned:'автоматически назначил диалог',case_status_changed:'изменил статус обращения',conversation_patient_link_changed:'изменил связь с карточкой',staff_assistant_context_requested:'запросил обработку диалога помощником',staff_assistant_proposal_prepared:'подготовил предложение задачи',staff_assistant_task_confirmed:'подтвердил задачу помощника',login_success:'вошёл в систему',login_failed:'неудачная попытка входа',logout:'вышел из системы'}[x.action]||x.action)+' · '+x.type+' '+x.resourceId+(x.status?' · '+x.previousStatus+' → '+x.status:'')+(x.action==='conversation_patient_link_changed'?' · '+(x.previousPatientId||'нет')+' → '+(x.patientId||'нет'):'')).join('\n')||'Пока нет событий';}catch(e){if(sequence===auditSequence&&!box.hidden)box.textContent=e.message;}};
  el('tg-pf-phone').addEventListener('input',()=>el('tg-patient-duplicates').replaceChildren());
  // One shared CRM entry point; Telegram does not need a separate login.
  if(readSession())window.crmRestoreSession();else{window.crmUiState?.clear();showLogin();}
})();
