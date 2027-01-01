const STAGES = [
      { num: 1, label: '1 · Первичный приём' },
      { num: 2, label: '2 · Продажа плана лечения' },
      { num: 3, label: '3 · Лечение' },
      { num: 4, label: '4 · Профосмотр' },
      { num: 5, label: '5 · Потенциальный клиент' }
    ];

    // Server-backed manual cards; legacy browser data is read only on explicit import.
    const DB = {patients:{}, inboxOrder:[]};
    const channelNames={telegram:'Telegram',vk:'VK',whatsapp:'WhatsApp',gmail:'Gmail',mailru:'Mail.ru'};
    function conversationIdFromReference(reference){if(typeof reference!=='string')return null;if(/^tg_-?\d{1,20}$/.test(reference))return reference.slice(3);if(/^(?:vk|wa)_-?\d{1,20}$/.test(reference)||/^(?:gmail|mailru)_[a-f0-9]{32}$/.test(reference))return reference;return null;}
    // Fingerprints only; edits to old examples are retained as user data.
    const oldPatientHashes={ivanov:'678ce3fc',smirnova:'5a4abae3',alexey:'dfcc47b3',site:'7ba6aa2e',mis:'396d6011'};
    const oldTaskHashes={t1:'4dcee95',t2:'6927ebd4',t3:'7fb0ffdb',t4:'fc7d9b50',t5:'512e16ff',t6:'40f30a8c'};
    function fingerprint(obj){let h=2166136261;const text=JSON.stringify(obj);for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,16777619);}return (h>>>0).toString(16);}
    let currentPatientId = null, searchSequence=0, searchTimer=null;
    let pendingStage = null, patientModalSeq=0, taskModalSeq=0;
    const localVisibilityFields=['name','phone','age','gender','channel','admin','doctor','stage','bonuses','nps','nospam','inclinic','plan','note'];
    const localDefaultHidden=new Set(['gender','channel','nps','inclinic','note']);
    function cardFieldVisible(p,key){return typeof p?.visibility?.[key]==='boolean'?p.visibility[key]:!localDefaultHidden.has(key);}
    function localFieldVisible(p,key){return window.crmCardFieldVisible?window.crmCardFieldVisible(key,p?.id||patientDraftId,p?.visibility,!localDefaultHidden.has(key)):cardFieldVisible(p,key);}
    function readLocalVisibility(){return Object.fromEntries(localVisibilityFields.map(key=>[key,document.getElementById('pf-show-'+key).checked]));}


    const STORAGE_KEY = 'cliniccrm_v13';

    const taskKey='cliniccrm_journey_tasks_v1';
    let manualReady=false, patientEditVersion=null, patientSaving=false, taskEditVersion=null, taskSaving=false, manualRevision=0,patientDraftId=null,taskDraftId=null,manualFetchSeq=0,manualAppliedSeq=0;
    function newId(prefix){const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);return prefix+'_'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');}
    function localInputValue(value){if(!value)return '';const d=new Date(value);if(Number.isNaN(d.getTime()))return '';return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
    function showManualError(id,message){document.getElementById(id).textContent=message;}
    function requireManual(){if(manualReady)return true;toast('Войдите в CRM, чтобы работать с серверными карточками и задачами');return false;}
    window.crmClearManual=function(){window.crmResolveImportDuplicate?.(false);manualReady=false;++manualRevision;DB.patients={};DB.inboxOrder=[];TASKS=[];currentPatientId=null;clearTimeout(searchTimer);++searchSequence;document.getElementById('patient-search').value='';document.getElementById('patient-search-results').replaceChildren();document.getElementById('patient-search-results').style.display='none';closePatientModal();closeTaskModal();document.getElementById('history-feed').replaceChildren();document.getElementById('pr-linked-tasks').replaceChildren();document.getElementById('task-staff-options').replaceChildren();document.getElementById('demo-patient-col').style.display='none';document.getElementById('comms-empty').style.display='';renderInbox();renderTasks();renderKanban();};
    window.crmRefreshManual=async function(){
      const revision=manualRevision,seq=++manualFetchSeq,data=await window.crmApi('/api/manual');if(revision!==manualRevision||seq<manualAppliedSeq)return;manualAppliedSeq=seq;
      if(data.user)window.crmUpdateUser(data.user);window.crmStaff=data.staff||[];const staff=document.getElementById('task-staff-options');staff.replaceChildren();(data.employees||[]).forEach(e=>staff.append(new Option(e.name,e.name)));
      DB.patients=Object.fromEntries(data.patients.map(p=>[p.id,p]));DB.inboxOrder=data.patients.map(p=>p.id).reverse();TASKS=data.tasks.slice().reverse();manualReady=true;
      renderInbox();renderTasks();renderKanban();
      if(currentPatientId && !DB.patients[currentPatientId]){currentPatientId=null;closePatientModal();document.getElementById('demo-patient-col').style.display='none';if(!window.tgHasSelectedChat?.())document.getElementById('comms-empty').style.display='';}else if(currentPatientId && !(window.tgHasSelectedChat&&window.tgHasSelectedChat()))renderPatient(currentPatientId,false);
    };
    function legacySnapshot(){
      let patients=[],tasks=[];const a=localStorage.getItem(STORAGE_KEY),b=localStorage.getItem(taskKey);
      if(a){const d=JSON.parse(a);if(!d||!d.patients||typeof d.patients!=='object'||Array.isArray(d.patients))throw Error('Старые карточки имеют неизвестный формат. Данные в браузере не изменены.');patients=Object.entries(d.patients).filter(([id,p])=>!oldPatientHashes[id]||fingerprint(p)!==oldPatientHashes[id]);}
      if(b){const data=JSON.parse(b);if(!Array.isArray(data))throw Error('Старые задачи имеют неизвестный формат. Данные в браузере не изменены.');tasks=data.filter(t=>t&&(!oldTaskHashes[t.id]||fingerprint(t)!==oldTaskHashes[t.id])).map(t=>[String(t.id||''),t]);}
      return {patients,tasks};
    }
    let importing=false,resolveImportDuplicate=null;
    window.crmResolveImportDuplicate=function(approved){if(!resolveImportDuplicate)return;const resolve=resolveImportDuplicate;resolveImportDuplicate=null;document.getElementById('import-duplicates-modal').classList.remove('open');document.getElementById('import-duplicates-list').replaceChildren();resolve(approved);};
    function reviewImportDuplicate(matches){return new Promise(resolve=>{resolveImportDuplicate=resolve;const list=document.getElementById('import-duplicates-list');list.replaceChildren();for(const item of matches){const row=document.createElement('div');row.style.margin='6px 0';row.textContent=(channelNames[item.kind]?channelNames[item.kind]+' · ':'Карточка · ')+(item.name||'Без имени')+' · '+(item.phone||'без телефона')+(item.source==='telegram'?' · не проверен':'');list.append(row);}document.getElementById('import-duplicates-modal').classList.add('open');});}

    window.crmImportLegacy=async function(){
      if(!requireManual()||importing)return;let snapshot,scope;const startedRevision=manualRevision;
      try{snapshot=legacySnapshot();scope=localStorage.getItem('cliniccrm_import_scope_v1');if(!scope){scope=newId('x').slice(2);localStorage.setItem('cliniccrm_import_scope_v1',scope);}if(!/^[a-f0-9]{32}$/.test(scope))throw Error('Не удалось определить источник импорта.');}catch(e){toast(e.message||'Не удалось прочитать данные браузера');return;}
      importing=true;let added=0,exists=0,failed=0;const errors=[];
      try{
        for(const [kind,items] of [['patient',snapshot.patients],['task',snapshot.tasks]])for(const [legacyId,original] of items){
          let record=JSON.parse(JSON.stringify(original));
          if(kind==='task'&&record.dueAt&&!/(?:Z|[+-]\d\d:\d\d)$/.test(record.dueAt)){const date=new Date(record.dueAt);if(!Number.isNaN(date.getTime()))record.dueAt=date.toISOString();}
          try{let acknowledgedDuplicates=[],result;for(;;){try{result=await window.crmApi('/api/manual/import','POST',{scope,kind,legacyId,record,acknowledgedDuplicates});break;}catch(e){if(e.code!=='possible_duplicate')throw e;const approved=await reviewImportDuplicate(e.details.matches);if(startedRevision!==manualRevision)throw Error('session_changed');if(!approved)throw Error('Совпадение оставлено в браузере; импорт пропущен.');acknowledgedDuplicates=e.details.matches.map(m=>m.id);}}if(result.status==='exists')exists++;else added++;}catch(e){if(e.message==='session_changed')throw e;failed++;errors.push((kind==='patient'?'Карточка ':'Задача ')+legacyId+': '+e.message);}
        }
        await window.crmRefreshManual();
        const message='Импорт: добавлено '+added+', уже было '+exists+', не удалось '+failed+'. Данные в браузере не удалены.';
        toast(message);return message+(errors.length?' '+errors.join(' | '):'');
      }catch(e){if(e.message!=='session_changed')toast('Импорт прерван. Повторите: уже перенесённые записи не дублируются.');}
      finally{importing=false;}
    };

    const CHANNEL_META = {
      call:  { icon: '📞', label: 'Звонок' },
      tg:    { icon: '✈️', label: 'Telegram' },
      vk:    { icon: '🌐', label: 'ВКонтакте' },
      email: { icon: '📧', label: 'Сайт · Форма' },
      mis:   { icon: '✔️', label: 'МИС' }
    };
    const CHANNEL_ICON_ALLOWLIST=new Set(Object.values(CHANNEL_META).map(item=>item.icon));
    const PERSON_ICON_ALLOWLIST=new Set(['👤','👨','👩']);
    const HISTORY_ICON_ALLOWLIST=new Set(['📝','📋','✏️','🔄','📞','✈️','🌐','📧','✔️','👤','✅','🚩']);
    function allowedIcon(value,allowlist,fallback){return typeof value==='string'&&allowlist.has(value)?value:fallback;}
    function textElement(tag,className,value){const node=document.createElement(tag);if(className)node.className=className;node.textContent=String(value??'');return node;}

    let patientModalMode = 'edit';

    function openPatientModal(mode) { ++patientModalSeq;
      if(!requireManual())return;
      patientModalMode = mode || 'edit';
      patientEditVersion=mode==='create'?null:DB.patients[currentPatientId]?.version;patientDraftId=mode==='create'?newId('p'):null;
      showManualError('patient-save-error','');document.getElementById('patient-duplicates').replaceChildren();
      const modal = document.getElementById('patient-modal');
      const title = document.getElementById('patient-modal-title');
      const sub = document.getElementById('patient-modal-sub');

      if (mode === 'create') {
        title.textContent = 'Новый пациент';
        sub.textContent = 'Создание карточки пациента';
        document.getElementById('pf-id').value = '';
        document.getElementById('pf-name').value = '';
        document.getElementById('pf-phone').value = '';
        document.getElementById('pf-age').value = '';
        document.getElementById('pf-gender').value = 'male';
        document.getElementById('pf-channel').value = 'tg';
        document.getElementById('pf-admin').value = '';
        document.getElementById('pf-doctor').value = '';
        document.getElementById('pf-stage').value = '1';
        document.getElementById('pf-bonuses').value = '0';
        document.getElementById('pf-nps').value = '';
        document.getElementById('pf-nospam').checked = false;
        document.getElementById('pf-inclinic').checked = false;
        document.getElementById('pf-plan').value = '';
        document.getElementById('pf-note').value = '';
      } else {
        const p = DB.patients[currentPatientId];
        if (!p) { toast('Пациент не выбран'); return; }
        title.textContent = 'Редактирование карточки';
        sub.textContent = p.name;
        document.getElementById('pf-id').value = p.id;
        document.getElementById('pf-name').value = p.name || '';
        document.getElementById('pf-phone').value = p.phone || '';
        document.getElementById('pf-age').value = p.age || '';
        document.getElementById('pf-gender').value = p.gender || '';
        // detect channel from icon
        let ch = 'call';
        if (p.channelIcon === '✈️') ch = 'tg';
        else if (p.channelIcon === '🌐') ch = 'vk';
        else if (p.channelIcon === '📧') ch = 'email';
        else if (p.channelIcon === '✔️') ch = 'mis';
        document.getElementById('pf-channel').value = ch;
        document.getElementById('pf-admin').value = p.admin || '';
        document.getElementById('pf-doctor').value = p.doctor || '';
        document.getElementById('pf-stage').value = String(p.stageNum || 1);
        document.getElementById('pf-bonuses').value = p.bonuses || 0;
        document.getElementById('pf-nps').value = p.nps != null ? p.nps : '';
        document.getElementById('pf-nospam').checked = !!p.noSpam;
        document.getElementById('pf-inclinic').checked = !!p.statusInClinic;
        document.getElementById('pf-plan').value = p.plan || '';
        document.getElementById('pf-note').value = p.note || '';
      }
      const shownPatient=patientModalMode==='edit'?DB.patients[currentPatientId]:null;
      window.crmFillStaff(document.getElementById('pf-assignee-user'),shownPatient?.assigneeUserId||'');
      localVisibilityFields.forEach(key=>{document.getElementById('pf-show-'+key).checked=localFieldVisible(shownPatient,key);});document.getElementById('pf-apply-all').checked=false;
      modal.classList.add('open');
      setTimeout(() => document.getElementById('pf-name').focus(), 50);
    }

    function closePatientModal() { ++patientModalSeq;
      document.getElementById('patient-modal').classList.remove('open');document.getElementById('patient-duplicates').replaceChildren();
    }

    async function savePatientCard(acknowledgedDuplicates=[],triggerButton=document.getElementById('patient-save-button')) {
      if(!requireManual()||patientSaving)return;
      const name=document.getElementById('pf-name').value.trim(),phone=document.getElementById('pf-phone').value.trim();
      if(!name||!phone){showManualError('patient-save-error','Укажите ФИО и телефон');return;}
      const creating=patientModalMode==='create',id=creating?patientDraftId:document.getElementById('pf-id').value;
      const old=creating?null:DB.patients[id];if(!creating&&!old){showManualError('patient-save-error','Карточка недоступна.');return;}
      const ch=document.getElementById('pf-channel').value,meta=CHANNEL_META[ch]||CHANNEL_META.call,gender=document.getElementById('pf-gender').value,npsRaw=document.getElementById('pf-nps').value;
      const p={...(old||{}),id,name,phone,visibility:old?.visibility||{},age:document.getElementById('pf-age').value.trim()||'—',gender:gender||'',emoji:gender==='female'?'👩':gender==='male'?'👨':'👤',channelIcon:meta.icon,channelLabel:meta.label,timeLabel:old?.timeLabel||'сейчас',unread:old?.unread||0,statusInClinic:document.getElementById('pf-inclinic').checked,admin:document.getElementById('pf-admin').value.trim()||'—',doctor:document.getElementById('pf-doctor').value.trim()||'—',stageNum:parseInt(document.getElementById('pf-stage').value,10)||1,stageTotal:5,noSpam:document.getElementById('pf-nospam').checked,bonuses:parseInt(document.getElementById('pf-bonuses').value,10)||0,nps:npsRaw===''?null:parseInt(npsRaw,10),preview:old?.preview||'Новая карточка',createdAt:old?.createdAt||new Date().toLocaleDateString('ru-RU'),plan:document.getElementById('pf-plan').value.trim(),note:document.getElementById('pf-note').value.trim(),history:[...(old?.history||[])]};
      p.assigneeUserId=document.getElementById('pf-assignee-user').value;
      if(window.crmUser?.role==='administrator'){delete p.plan;delete p.bonuses;}
      p.history.unshift({type:'system',icon:creating?'📋':'✏️',title:creating?'Карточка создана':'Карточка обновлена',date:nowLabel(),body:creating?'Пациент добавлен в CRM':'Данные пациента изменены'});
      if(creating&&p.note)p.history.unshift({type:'note',icon:'📝',title:'Заметка',date:nowLabel(),body:p.note});
      const seq=patientModalSeq,startedRevision=manualRevision;patientSaving=true;document.getElementById('patient-save-button').disabled=true;showManualError('patient-save-error','');
      try{const values=readLocalVisibility();if(window.crmUser?.role==='administrator'){delete values.plan;delete values.bonuses;}const result=await window.crmApi('/api/manual/patients/'+id,'PUT',{record:p,expectedVersion:patientEditVersion,acknowledgedDuplicates,personalVisibility:{all:document.getElementById('pf-apply-all').checked,values}});if(!result.personalVisibilityApplied){showManualError('patient-save-error','Карточка сохранена, но настройки отображения не применены. Дождитесь окончания обновления сайта и откройте карточку заново.');await window.crmRefreshManual();return;}window.crmUpdateUser(result.user);await window.crmRefreshManual();if(seq!==patientModalSeq||startedRevision!==manualRevision)return;await window.crmSaved(triggerButton);if(seq!==patientModalSeq||!manualReady)return;closePatientModal();showView('comms');selectPatient(id);toast('Карточка сохранена');}
      catch(e){if(e.message!=='session_changed'){showManualError('patient-save-error',e.message);if(e.code==='possible_duplicate'){const phoneAtReview=phone;window.crmShowDuplicates('patient-duplicates',e.details.matches,(ids,button)=>{if(document.getElementById('pf-phone').value.trim()!==phoneAtReview){showManualError('patient-save-error','Телефон изменён. Проверьте совпадения заново.');document.getElementById('patient-duplicates').replaceChildren();return;}savePatientCard(ids,button);});}}}
      finally{patientSaving=false;document.getElementById('patient-save-button').disabled=false;}
    }

    async function savePatientNote() {
      if(!requireManual())return;const input=document.getElementById('msg-input'),p=DB.patients[currentPatientId],text=input.value.trim();if(!p||!text)return;
      const next={...p,history:[{type:'note',icon:'📝',title:'Внутренняя заметка · пациенту не отправлено',date:nowLabel(),body:text},...p.history],preview:'Заметка: '+text.slice(0,40),unread:0};
      try{await window.crmApi('/api/manual/patients/'+p.id,'PUT',{record:next,expectedVersion:p.version});if(input.value.trim()===text)input.value='';window.crmUiState?.capture();await window.crmRefreshManual();toast('Внутренняя заметка сохранена; пациенту ничего не отправлено');}catch(e){if(e.message!=='session_changed')toast(e.message);}
    }

    function nowLabel() {
      const d = new Date();
      return 'сегодня ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
    }

    // ===== ACTIONS =====
    function actionCreateTask() { openTaskEditor(); }

    function openStageModal() {
      const p = DB.patients[currentPatientId];
      if (pendingStage == null) pendingStage = p.stageNum;
      const box = document.getElementById('stage-options');
      box.replaceChildren();
      for(const stage of STAGES){
        const option=document.createElement('div');
        option.className='stage-option'+(stage.num===pendingStage?' selected':'');
        option.append(textElement('div','font-medium text-[14px] text-slate-800',stage.label));
        option.addEventListener('click',()=>{pendingStage=stage.num;openStageModal();});
        box.append(option);
      }
      document.getElementById('stage-modal').classList.add('open');
    }

    function closeStageModal() {
      document.getElementById('stage-modal').classList.remove('open');
      pendingStage = null;
    }

    async function confirmStage() {if(pendingStage==null)return;const id=currentPatientId,stage=pendingStage,button=document.getElementById('stage-save');button.disabled=true;try{if(await movePatientStage(id,stage)){await window.crmSaved(button);if(pendingStage===stage&&currentPatientId===id)closeStageModal();}}finally{button.disabled=false;}}

    // ===== RENDER =====
    function updateInboxCount() {
      const telegramCount = window.getTelegramInboxCount ? window.getTelegramInboxCount() : 0;
      document.getElementById('inbox-count').textContent = String(DB.inboxOrder.length + (Number.isFinite(telegramCount) ? telegramCount : 0));
    }
    function renderInbox() {
      const list=document.getElementById('inbox-list');
      if(!list)return;
      list.replaceChildren();
      if(window.renderTelegramInboxItems)window.renderTelegramInboxItems(list);
      for(const id of DB.inboxOrder){
        const patient=DB.patients[id];
        if(!patient)continue;
        const item=document.createElement('div');
        item.className='sidebar-item px-4 py-3.5'+(id===currentPatientId&&!(window.tgHasSelectedChat&&window.tgHasSelectedChat())?' active':'');
        item.addEventListener('click',()=>selectPatient(id));

        const row=document.createElement('div');row.className='sidebar-item-row';
        const icon=textElement('div','ch-icon',allowedIcon(patient.channelIcon,CHANNEL_ICON_ALLOWLIST,'👤'));
        const body=document.createElement('div');body.className='ch-body';
        const top=document.createElement('div');top.className='ch-top';
        const title=patient.channelIcon==='📞'?patient.phone:patient.name;
        top.append(textElement('span','ch-name',title));
        if(Number(patient.unread)>0)top.append(textElement('span','unread',patient.unread));
        else top.append(textElement('span','ch-time',patient.timeLabel));
        body.append(top,textElement('div','ch-preview','Карточка · '+String(patient.preview??'')));
        row.append(icon,body);item.append(row);list.append(item);
      }
      updateInboxCount();
    }


    function renderPatient(id, showToast = true) {
      const p = DB.patients[id];
      if (!p) return;
      currentPatientId = id;
      document.getElementById('comms-empty').style.display='none';
      document.getElementById('demo-patient-col').style.display='';
      const stage = STAGES.find(s => s.num === p.stageNum);

      document.getElementById('p-emoji').textContent = allowedIcon(p.emoji,PERSON_ICON_ALLOWLIST,'👤');
      document.getElementById('p-name').textContent = p.name;
      document.getElementById('p-age').textContent = p.age;
      document.getElementById('p-admin').textContent = p.admin;
      document.getElementById('p-doctor').textContent = p.doctor;
      const stageEl = document.getElementById('p-stage'); stageEl.textContent = stage ? stage.label : '—'; stageEl.className = 'badge indigo';
      document.getElementById('p-progress').style.width = ((p.stageNum / p.stageTotal) * 100) + '%';
      document.getElementById('p-progress-label').textContent = p.stageNum + ' из ' + p.stageTotal;

      const statusEl = document.getElementById('p-status-badge');
      if (p.statusInClinic) {
        statusEl.className = 'badge green';
        statusEl.textContent = '● В клинике';
      } else {
        statusEl.className = 'badge';
        statusEl.textContent = 'не в клинике';
      }

      document.getElementById('p-name').style.display=localFieldVisible(p,'name')?'':'none';document.getElementById('p-emoji').textContent=localFieldVisible(p,'name')?allowedIcon(p.emoji,PERSON_ICON_ALLOWLIST,'👤'):'👤';
      document.getElementById('p-age').style.display=localFieldVisible(p,'age')?'':'none';document.getElementById('p-status-badge').style.display=localFieldVisible(p,'inclinic')?'':'none';document.getElementById('p-admin-wrap').style.display=localFieldVisible(p,'admin')?'':'none';document.getElementById('p-doctor-wrap').style.display=localFieldVisible(p,'doctor')?'':'none';document.querySelector('#patient-header .patient-stage').style.display=localFieldVisible(p,'stage')?'':'none';
      const badges=document.getElementById('p-badges');badges.replaceChildren();
      if(p.noSpam&&localFieldVisible(p,'nospam'))badges.append(textElement('div','flag-pulse badge rose','🚩 Отказ от рассылок'));
      if(Number.isFinite(p.bonuses)&&p.bonuses>0&&localFieldVisible(p,'bonuses'))badges.append(textElement('div','badge amber','💰 '+p.bonuses.toLocaleString('ru-RU')+' ₽'));
      if(Number.isFinite(p.nps)&&localFieldVisible(p,'nps'))badges.append(textElement('div','badge sky','⭐ NPS '+p.nps));
      if(!badges.childElementCount){const empty=textElement('span','','нет меток');empty.style.fontSize='12px';empty.style.color='#cbd5e1';badges.append(empty);}

      const feed=document.getElementById('history-feed'),history=Array.isArray(p.history)?p.history:[];
      document.getElementById('history-count').textContent=history.length+' событий';feed.replaceChildren();
      for(const entry of history){
        const item=entry&&typeof entry==='object'?entry:{};
        const row=document.createElement('div');row.className='hist-item';
        const top=document.createElement('div');top.className='hist-top';
        top.append(textElement('span','hist-icon',allowedIcon(item.icon,HISTORY_ICON_ALLOWLIST,'•')));
        top.append(textElement('span','hist-title',item.title));
        top.append(textElement('span','hist-date',item.date));
        const content=textElement('div','hist-body',historyText(item.body));content.style.whiteSpace='pre-wrap';
        row.append(top,content);feed.append(row);
      }

      // Profile card (design)
      renderProfileCard(p);renderPatientRelations(p.id);
      renderInbox();
      if (showToast) toast('Карточка: ' + p.name);
    }

    function historyText(value){
      const source=String(value??'');
      const text=source
        .replace(/<(script|style|iframe|object|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
        .replace(/<br\s*\/?\s*>/gi,'\n')
        .replace(/<\/(?:div|p|li|tr|h[1-6])\s*>/gi,'\n')
        .replace(/<[^>]*>/g,'');
      return text.replace(/&(#(?:x[\da-f]{1,6}|\d{1,7})|amp|lt|gt|quot|apos|nbsp);/gi,(match,entity)=>{
        const named={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:'\u00a0'};
        if(Object.hasOwn(named,entity.toLowerCase()))return named[entity.toLowerCase()];
        const numeric=entity[1].toLowerCase()==='x'?Number.parseInt(entity.slice(2),16):Number.parseInt(entity.slice(1),10);
        return Number.isInteger(numeric)&&numeric>0&&numeric<=0x10ffff&&!(numeric>=0xd800&&numeric<=0xdfff)?String.fromCodePoint(numeric):'\uFFFD';
      }).trim();
    }
    function initials(name) {
      const parts = (name || '').trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return '?';
      if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }

    function renderProfileCard(p) {
      const av = document.getElementById('pr-avatar');
      av.textContent = initials(p.name);
      av.className = 'profile-avatar ' + (p.gender === 'male' ? 'male' : (p.gender === 'female' ? 'female' : ''));
      document.getElementById('pr-name').textContent = p.name;
      document.getElementById('pr-name').style.display=localFieldVisible(p,'name')?'':'none';
      av.textContent=localFieldVisible(p,'name')?initials(p.name):'👤';
      const since = p.createdAt || '';
      document.getElementById('pr-since').textContent = since ? 'Пациент с ' + since : 'Дата создания не указана';

      const tags=document.getElementById('pr-tags');tags.replaceChildren();
      const ageTag=!p.age||!/\d+/.test(String(p.age))?'Возраст не указан':(parseInt(p.age,10)<18?'Ребёнок':'Взрослый');
      if(localFieldVisible(p,'age'))tags.append(textElement('span','tag muted',ageTag));
      if(typeof p.plan==='string'&&p.plan&&localFieldVisible(p,'plan')){
        const short=p.plan.split('·')[0].trim().slice(0,24);tags.append(textElement('span','tag',short));
      }else if(p.stageNum===1&&localFieldVisible(p,'stage'))tags.append(textElement('span','tag','Первичный'));

      const spam = document.getElementById('pr-spam');
      spam.style.display = p.noSpam && localFieldVisible(p,'nospam') ? 'flex' : 'none';

      document.getElementById('pr-phone').textContent = p.phone || '—';
      const adminName = p.admin && p.admin !== '—' ? p.admin : 'Не назначен';
      document.getElementById('pr-admin-name').textContent = adminName;
      document.getElementById('pr-admin-av').textContent = initials(adminName);
      const doc = p.doctor && p.doctor !== '—' ? p.doctor : 'Не назначен';
      const docEl = document.getElementById('pr-doctor');
      docEl.textContent = doc;
      docEl.className = 'value' + (doc === 'Не назначен' ? ' muted' : '');
      document.getElementById('pr-bonuses').textContent =
        (p.bonuses > 0 ? p.bonuses.toLocaleString('ru-RU') + ' ₽' : '— ₽');

      const stage = STAGES.find(s => s.num === p.stageNum);
      document.getElementById('pr-process').textContent = stage ? stage.label.replace(/^\d+ · /, '') : '—';
      const statusMap = {
        1: 'Новое обращение',
        2: 'Согласование плана',
        3: 'Лечение в процессе',
        4: 'Плановый контроль',
        5: 'В базе прогрева'
      };
      document.getElementById('pr-process-status').textContent = statusMap[p.stageNum] || '—';
      for(const key of ['phone','admin','doctor','bonuses'])document.getElementById('pr-'+key).closest('.profile-row').style.display=localFieldVisible(p,key)?'':'none';
      document.querySelector('#profile-card .process-box').style.display=localFieldVisible(p,'stage')?'':'none';
      const extras={gender:p.gender==='male'?'Мужской':p.gender==='female'?'Женский':'Не указан',channel:p.channelLabel||'Не указан',nps:p.nps==null?'Не указан':String(p.nps),inclinic:p.statusInClinic?'Да':'Нет',note:p.note||'Не указана'};
      for(const [key,value] of Object.entries(extras)){document.getElementById('pr-'+key).textContent=value;document.querySelector('[data-profile-extra="'+key+'"]').style.display=localFieldVisible(p,key)?'':'none';}
      document.getElementById('pr-extra-fields').style.display=Object.keys(extras).some(key=>localFieldVisible(p,key))?'':'none';

    }

    function selectPatient(id) { closePatientModal();if (window.tgShowDemo) window.tgShowDemo(); renderPatient(id); }

    function renderKanban() {
      const byStage=new Map(STAGES.map(stage=>[stage.num,[]]));
      for(const patient of Object.values(DB.patients))if(byStage.has(patient.stageNum))byStage.get(patient.stageNum).push(patient);
      const headBg={1:'#f0f9ff',2:'#eef2ff',3:'#f5f3ff',4:'#ecfdf5',5:'#fffbeb'};
      const board=document.getElementById('kanban-board');if(!board)return;board.replaceChildren();

      for(const stage of STAGES){
        const patients=byStage.get(stage.num)||[];
        const column=document.createElement('div');column.className='kanban-col';column.dataset.stage=String(stage.num);
        Object.assign(column.style,{flex:'0 0 240px',width:'240px',minWidth:'240px',display:'flex',flexDirection:'column',background:'#fff',borderRadius:'16px',border:'1px solid #e2e8f0',overflow:'hidden',height:'100%'});
        column.addEventListener('dragover',kanbanDragOver);column.addEventListener('dragleave',kanbanDragLeave);column.addEventListener('drop',kanbanDrop);

        const header=document.createElement('div');header.className='kanban-col-head';
        Object.assign(header.style,{background:headBg[stage.num],padding:'12px 16px',borderBottom:'1px solid #f1f5f9',display:'flex',justifyContent:'space-between',alignItems:'center',fontSize:'13px',fontWeight:'600'});
        header.append(textElement('span','',stage.label),textElement('span','badge',patients.length));
        const body=document.createElement('div');body.className='kanban-col-body';
        Object.assign(body.style,{flex:'1',overflowY:'auto',padding:'10px',display:'flex',flexDirection:'column',gap:'8px'});

        if(!patients.length){
          const empty=textElement('div','','перетащите карточку');
          Object.assign(empty.style,{fontSize:'12px',color:'#cbd5e1',textAlign:'center',padding:'24px 0'});body.append(empty);
        }
        for(const patient of patients){
          const card=document.createElement('div');card.className='kanban-card';card.draggable=true;
          card.dataset.id=String(patient.id??'');card.dataset.stage=String(stage.num);
          card.addEventListener('dragstart',kanbanDragStart);card.addEventListener('dragend',kanbanDragEnd);
          card.addEventListener('click',()=>{if(!window._kanbanDragged){showView('comms');selectPatient(patient.id);}});
          const name=textElement('div','',patient.name);Object.assign(name.style,{fontSize:'13px',fontWeight:'500'});
          const channel=textElement('div','',patient.channelLabel);Object.assign(channel.style,{fontSize:'11px',color:'#94a3b8',marginTop:'4px'});
          const preview=textElement('div','',patient.preview);Object.assign(preview.style,{fontSize:'11px',color:'#64748b',marginTop:'4px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'});
          card.append(name,channel,preview);
          if(patient.noSpam){const flag=document.createElement('div');flag.style.marginTop='6px';flag.append(textElement('span','badge rose','🚩'));card.append(flag);}
          const controls=document.createElement('div');controls.className='move-btns';
          for(const [label,nextStage,title,disabled] of [['←',stage.num-1,'На этап назад',stage.num<=1],['→',stage.num+1,'На этап вперёд',stage.num>=5]]){
            const button=document.createElement('button');button.type='button';button.textContent=label;button.title=title;button.disabled=disabled;
            button.addEventListener('click',event=>{event.stopPropagation();void movePatientStage(patient.id,nextStage);});controls.append(button);
          }
          card.append(controls);body.append(card);
        }
        column.append(header,body);board.append(column);
      }
    }

    let _dragPatientId = null;
    window._kanbanDragged = false;

    function kanbanDragStart(e) {
      const card = e.target.closest('.kanban-card');
      if (!card) return;
      _dragPatientId = card.getAttribute('data-id');
      window._kanbanDragged = false;
      card.classList.add('dragging');
      e.dataTransfer.setData('text/plain', _dragPatientId);
      e.dataTransfer.effectAllowed = 'move';
    }
    function kanbanDragEnd(e) {
      const card = e.target.closest('.kanban-card');
      if (card) card.classList.remove('dragging');
      document.querySelectorAll('.kanban-col.drag-over').forEach(c => c.classList.remove('drag-over'));
      setTimeout(() => { window._kanbanDragged = false; }, 50);
    }
    function kanbanDragOver(e) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const col = e.target.closest('.kanban-col');
      if (col) col.classList.add('drag-over');
    }
    function kanbanDragLeave(e) {
      const col = e.target.closest('.kanban-col');
      if (col && !col.contains(e.relatedTarget)) col.classList.remove('drag-over');
    }
    function kanbanDrop(e) {
      e.preventDefault();
      window._kanbanDragged = true;
      const col = e.target.closest('.kanban-col');
      if (!col) return;
      col.classList.remove('drag-over');
      const stage = parseInt(col.getAttribute('data-stage'), 10);
      const id = e.dataTransfer.getData('text/plain') || _dragPatientId;
      if (!id || !stage) return;
      movePatientStage(id, stage);
    }

    async function movePatientStage(id,newStage) {
      if(!requireManual())return;newStage=parseInt(newStage,10);const p=DB.patients[id];if(!p||newStage<1||newStage>5||p.stageNum===newStage)return;
      const old=STAGES.find(x=>x.num===p.stageNum),neu=STAGES.find(x=>x.num===newStage);
      const next={...p,stageNum:newStage,history:[{type:'system',icon:'🔄',title:'Смена этапа',date:nowLabel(),body:'Этап: '+(old?.label||'—')+' → '+neu.label},...p.history]};
      try{await window.crmApi('/api/manual/patients/'+id,'PUT',{record:next,expectedVersion:p.version,createStageTask:true});await window.crmRefreshManual();toast('Этап изменён');return true;}catch(e){if(e.message!=='session_changed')toast(e.message);}
    }

    let TASKS = [];
    let taskFilter = 'all';

    function filterTasks(f) {
      taskFilter = f;
      ['all','overdue','done'].forEach(x => {
        const el = document.getElementById('tf-' + x);
        if (el) el.className = 'badge' + (x === f ? ' teal' : '');
      });
      renderTasks();
    }

    function renderTasks() {
      const list = document.getElementById('tasks-list');
      const stats = document.getElementById('tasks-stats');
      if (!list) return;
      let items = TASKS.slice();
      if (taskFilter === 'overdue') items = items.filter(t => t.overdue && !t.done);
      else if (taskFilter === 'done') items = items.filter(t => t.done);
      else items = items.filter(t => !t.done).concat(items.filter(t => t.done));

      const open = TASKS.filter(t => !t.done).length;
      const od = TASKS.filter(t => t.overdue && !t.done).length;
      const done = TASKS.filter(t => t.done).length;
      if(stats){
        stats.replaceChildren();
        for(const [number,label,color] of [[open,'Открытых',''],[od,'Просрочено','#e11d48'],[done,'Выполнено','#0d9488']]){
          const stat=document.createElement('div');stat.className='tasks-stat';
          const count=textElement('div','n',number);if(color)count.style.color=color;
          stat.append(count,textElement('div','l',label));stats.append(stat);
        }
      }

      list.replaceChildren();
      if(!items.length){const empty=textElement('div','','Нет задач в этом фильтре');Object.assign(empty.style,{padding:'24px',color:'#94a3b8',textAlign:'center'});list.append(empty);return;}
      for(const task of items){
        const card=document.createElement('div');card.className='task-card'+(task.done?' done':'')+(task.overdue&&!task.done?' overdue':'');
        const check=document.createElement('div');check.className='task-check'+(task.done?' on':'');check.textContent=task.done?'✓':'';
        check.addEventListener('click',event=>{event.stopPropagation();void toggleTask(task.id);});
        const body=document.createElement('div');body.className='task-body';body.addEventListener('click',()=>openTaskEditor(task.id));
        const title=textElement('div','task-title',task.title),meta=document.createElement('div');meta.className='task-meta';
        meta.append(textElement('span','','👤 '+String(task.patient??'')),textElement('span','','👷 '+String(task.assignee??'')),textElement('span','','🏷 '+String(task.source??'')));
        body.append(title,meta);
        const right=document.createElement('div');right.className='task-right';
        right.append(textElement('div','badge'+(task.overdue&&!task.done?' rose':''),task.due));
        const edit=document.createElement('button');edit.type='button';edit.className='badge';edit.textContent='Редактировать';edit.addEventListener('click',()=>openTaskEditor(task.id));
        right.append(edit);card.append(check,body,right);list.append(card);
      }
    }

    async function toggleTask(id) {
      if(!requireManual())return;const t=TASKS.find(x=>x.id===id);if(!t)return;
      try{await window.crmApi('/api/manual/tasks/'+id,'PUT',{record:{...t,done:!t.done,overdue:t.done?t.overdue:false},expectedVersion:t.version});await window.crmRefreshManual();}catch(e){if(e.message!=='session_changed')toast(e.message);}
    }
    function openTaskPatient(pid) {
      if(!pid)return;const chatId=conversationIdFromReference(pid);if(chatId){showView('comms');window.tgSelect(chatId);return;}
      if(!DB.patients[pid]){toast('Пациент не найден');return;}showView('comms');selectPatient(pid);
    }
    let editingTaskId=null;
    function addDemoTask(){openTaskEditor();}
    function openTaskEditor(id){++taskModalSeq;
      if(!requireManual())return;const task=id?TASKS.find(t=>t.id===id):null;if(id&&!task)return;editingTaskId=task?task.id:null;taskEditVersion=task?.version??null;taskDraftId=task?null:newId('t');showManualError('task-save-error','');
      document.getElementById('task-modal-title').textContent=task?'Редактирование задачи':'Новая задача';window.crmFillStaff(document.getElementById('task-assignee-user'),task?.assigneeUserId||'');document.getElementById('task-title').value=task?.title||'';document.getElementById('task-assignee').value=task?.assignee==='—'?'':task?.assignee||'';document.getElementById('task-due').value=localInputValue(task?.dueAt);
      const legacy=task&&!task.dueAt&&task.due&&task.due!=='без срока'?task.due:'';document.getElementById('task-legacy-due').textContent=legacy?'Прежний срок: '+legacy+' (без точной даты)':'';document.getElementById('task-clear-legacy-wrap').style.display=legacy?'':'none';document.getElementById('task-clear-legacy').checked=false;
      document.getElementById('task-open-patient').style.display=task?.patientId?'':'none';const select=document.getElementById('task-patient');select.replaceChildren(new Option('Без пациента',''));
      Object.values(DB.patients).forEach(p=>select.add(new Option(p.name+' · карточка',p.id)));(window.getTelegramPatientOptions?.()||[]).forEach(p=>select.add(new Option(p.name+' · '+(channelNames[p.channel]||'Канал'),p.id)));
      select.value=task?.patientId||'';document.getElementById('task-modal').classList.add('open');document.getElementById('task-title').focus();
    }
    window.crmOpenTaskById=function(id){if(!TASKS.some(t=>t.id===id)){toast('Задача недоступна.');return;}showView('tasks');openTaskEditor(id);};
    window.crmGetManualPatientOptions=()=>Object.values(DB.patients).map(p=>({id:p.id,name:p.name,phone:p.phone}));
    window.crmOpenPatientRef=function(ref){if(!ref)return;closePatientModal();const chatId=conversationIdFromReference(ref);if(chatId){showView('comms');window.tgSelect(chatId);return;}if(!DB.patients[ref]){toast('Карточка не найдена');return;}showView('comms');selectPatient(ref);};
    window.crmShowDuplicates=function(container,matches,proceed){const box=document.getElementById(container);box.replaceChildren();const title=document.createElement('p');title.textContent='Возможные совпадения по телефону. Сначала проверьте карточки: один номер может принадлежать разным людям.';box.append(title);for(const p of matches){const row=document.createElement('div'),button=document.createElement('button');row.style.margin='5px 0';button.type='button';button.className='badge';button.textContent=(channelNames[p.kind]?channelNames[p.kind]+' · ':'Карточка · ')+(p.name||'Без имени')+' · '+(p.phone||'без телефона')+(p.source==='telegram'?' · телефон не проверен':'');button.onclick=()=>window.crmOpenPatientRef(p.id);row.append(button);box.append(row);}const button=document.createElement('button');button.type='button';button.className='badge';button.textContent='Проверено — сохранить отдельно';button.onclick=()=>proceed(matches.map(p=>p.id),button);box.append(button);};
    function renderPatientRelations(id){window.crmRenderRelatedTasks('pr-linked-tasks',id);}
    window.crmRenderRelatedTasks=function(container,ref){const box=document.getElementById(container);box.replaceChildren();const tasks=TASKS.filter(t=>t.patientId===ref);if(!tasks.length){box.textContent='Нет связанных задач';return;}for(const task of tasks){const b=document.createElement('button');b.type='button';b.className='badge';b.textContent=(task.done?'✓ ':'')+task.title;b.onclick=()=>{showView('tasks');openTaskEditor(task.id);};box.append(b);}};
    window.crmTaskForReference=function(ref){if(!requireManual())return;openTaskEditor();const select=document.getElementById('task-patient');select.value=ref;if(select.value!==ref){closeTaskModal();toast('Связанная запись недоступна.');}};
    window.crmTaskForManual=()=>{if(currentPatientId)window.crmTaskForReference(currentPatientId);};
    window.crmPatientSearch=function(){const q=document.getElementById('patient-search').value.trim(),seq=++searchSequence,box=document.getElementById('patient-search-results');clearTimeout(searchTimer);box.replaceChildren();if(!q){box.style.display='none';return;}box.style.display='';if(!manualReady){box.textContent='Войдите в CRM для поиска.';return;}box.textContent='Поиск…';searchTimer=setTimeout(async()=>{try{const result=await window.crmApi('/api/patients/search?q='+encodeURIComponent(q));if(seq!==searchSequence)return;box.replaceChildren();if(!result.items.length){box.textContent='Нет совпадений. Для поиска укажите хотя бы 2 буквы или 3 цифры.';return;}for(const item of result.items){const row=document.createElement('div'),b=document.createElement('button');row.style.margin='5px 0';b.type='button';b.className='badge';b.textContent=(channelNames[item.kind]?channelNames[item.kind]+' · ':'Карточка · ')+(item.name||'Без имени')+(item.phone?' · '+item.phone:'')+(item.source==='telegram'?' · телефон не проверен':'');b.onclick=()=>window.crmOpenPatientRef(item.id);row.append(b);box.append(row);}}catch(e){if(seq===searchSequence)box.textContent=e.message;}},200);};
    function openTaskLinkedPatient(){const task=TASKS.find(t=>t.id===editingTaskId);if(!task?.patientId)return;const id=task.patientId;closeTaskModal();openTaskPatient(id);}
    function closeTaskModal(){++taskModalSeq;document.getElementById('task-modal').classList.remove('open');editingTaskId=null;}
    async function saveTask(){
      if(!requireManual()||taskSaving)return;const title=document.getElementById('task-title').value.trim();if(!title){showManualError('task-save-error','Укажите задачу');return;}
      const dateValue=document.getElementById('task-due').value,date=dateValue?new Date(dateValue):null;if(date&&Number.isNaN(date.getTime())){showManualError('task-save-error','Проверьте срок');return;}
      const task=editingTaskId&&TASKS.find(t=>t.id===editingTaskId);if(editingTaskId&&!task){showManualError('task-save-error','Задача недоступна');return;}
      const keepLegacy=task&&!task.dueAt&&task.due&&task.due!=='без срока'&&!date&&!document.getElementById('task-clear-legacy').checked;
      const record={...task,title,assigneeUserId:document.getElementById('task-assignee-user').value,assignee:document.getElementById('task-assignee').value.trim()||'—',patientId:document.getElementById('task-patient').value,dueAt:date?date.toISOString():null,due:date?date.toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}):keepLegacy?task.due:'без срока',overdue:keepLegacy?task.overdue:!!(date&&date.getTime()<Date.now()),done:task?.done||false,source:task?.source||'Вручную'};
      const id=editingTaskId||taskDraftId,seq=taskModalSeq,startedRevision=manualRevision;taskSaving=true;document.getElementById('task-save-button').disabled=true;showManualError('task-save-error','');
      try{await window.crmApi('/api/manual/tasks/'+id,'PUT',{record,expectedVersion:taskEditVersion});await window.crmRefreshManual();if(seq!==taskModalSeq||startedRevision!==manualRevision)return;await window.crmSaved(document.getElementById('task-save-button'));if(seq!==taskModalSeq||!manualReady)return;closeTaskModal();filterTasks('all');toast('Задача сохранена');}
      catch(e){if(e.message!=='session_changed')showManualError('task-save-error',e.message);}
      finally{taskSaving=false;document.getElementById('task-save-button').disabled=false;}
    }
    const oldRenderTasks=renderTasks;renderTasks=function(){TASKS.forEach(t=>{if(t.dueAt&&!t.done){const d=new Date(t.dueAt);t.overdue=d.getTime()<Date.now();t.due=d.toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});}});oldRenderTasks();};

    function showView(name) {
      if (!document.getElementById('view-' + name)) return;
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      const view = document.getElementById('view-' + name);
      if (view) view.classList.add('active');
      const nav = document.getElementById('nav-' + name);
      if (nav) nav.classList.add('active');
      if (name === 'kanban') renderKanban();
      if (name === 'tasks') renderTasks();
    }

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(window._toastTimer);
      window._toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
    }

    window.crmCaptureManualUi=function(){
      const view=document.querySelector('.view.active')?.id?.replace('view-','')||'comms';
      const patient=document.getElementById('patient-modal').classList.contains('open')?{mode:patientModalMode,id:patientModalMode==='create'?patientDraftId:document.getElementById('pf-id').value,version:patientEditVersion,fields:window.crmUiState.fields('patient-modal')}:null;
      const task=document.getElementById('task-modal').classList.contains('open')?{id:editingTaskId||taskDraftId,creating:!editingTaskId,version:taskEditVersion,fields:window.crmUiState.fields('task-modal')}:null;
      return {view,selected:window.tgHasSelectedChat?.()?null:currentPatientId,patient,task,manualText:document.getElementById('msg-input').value};
    };
    window.crmRestoreManualUi=function(saved,hasTelegram){
      if(!saved||!manualReady)return false;
      if(!hasTelegram&&saved.selected){if(!DB.patients[saved.selected])return false;selectPatient(saved.selected);document.getElementById('msg-input').value=typeof saved.manualText==='string'?saved.manualText:'';}
      if(saved.patient){const p=saved.patient;if(p.mode==='edit'){if(!DB.patients[p.id])return false;selectPatient(p.id);openPatientModal('edit');const changed=patientEditVersion!==p.version;patientEditVersion=p.version;window.crmUiState.apply('patient-modal',p.fields);if(changed)showManualError('patient-save-error','Карточка изменилась после открытия черновика. Скопируйте свои изменения и откройте карточку заново.');}else if(p.mode==='create'&&/^p_[a-f0-9]{32}$/.test(p.id)){openPatientModal('create');patientDraftId=p.id;window.crmUiState.apply('patient-modal',p.fields);}else return false;}
      if(saved.task){const task=saved.task;if(task.creating&&/^t_[a-f0-9]{32}$/.test(task.id)){openTaskEditor();taskDraftId=task.id;window.crmUiState.apply('task-modal',task.fields);}else{if(!TASKS.some(t=>t.id===task.id))return false;openTaskEditor(task.id);const changed=taskEditVersion!==task.version;taskEditVersion=task.version;window.crmUiState.apply('task-modal',task.fields);if(changed)showManualError('task-save-error','Задача изменилась после открытия черновика. Скопируйте свои изменения и откройте задачу заново.');}}
      if(['comms','kanban','tasks'].includes(saved.view))showView(saved.view);return true;
    };
    renderInbox();

    document.getElementById('pf-phone').addEventListener('input',()=>document.getElementById('patient-duplicates').replaceChildren());
