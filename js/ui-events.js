'use strict';

// The UI uses delegated, allow-listed actions instead of executable HTML attributes.
(function installUiEvents(){
  const examples=Object.freeze({
    'patient-search':'Найди пациента по имени ',
    'open-tasks':'Покажи мои открытые задачи',
    'available-slots':'Покажи свободные окна',
    'prepare-task':'Подготовь задачу по этому диалогу',
    'summarize-chat':'Кратко перескажи переписку'
  });
  const toastMessages=Object.freeze({
    'doctor-filter':'Фильтр по врачу',
    'clinic-filter':'Фильтр по филиалу'
  });
  const actions=Object.freeze({
    'view':element=>window.showView?.(element.dataset.view),
    'open-assistant':()=>window.crmOpenAssistant?.(),
    'open-ai-settings':()=>window.crmOpenAiSettings?.(),
    'open-integrations':()=>window.crmOpenIntegrations?.(),
    'open-staff':()=>window.crmOpenStaff?.(),
    'session-action':()=>window.crmSessionAction?.(),
    'toggle-user-menu':()=>window.crmToggleUserMenu?.(),
    'logout':()=>window.tgLogout?.(),
    'open-patient':element=>{
      if(['create','edit'].includes(element.dataset.mode))window.openPatientModal?.(element.dataset.mode);
    },
    'open-external-schedule':()=>window.crmOpenExternalSchedule?.(),
    'open-availability':()=>window.crmOpenAvailability?.(),
    'create-task':()=>window.actionCreateTask?.(),
    'open-stage':()=>window.openStageModal?.(),
    'save-patient-note':()=>window.savePatientNote?.(),
    'task-for-manual-patient':()=>window.crmTaskForManual?.(),
    'view-telegram-patient':()=>window.tgViewPatient?.(),
    'edit-telegram-patient':()=>window.tgEditPatient?.(),
    'send-telegram':()=>window.tgSend?.(),
    'retry-summary':()=>window.tgRetrySummary?.(),
    'take-chat':()=>window.tgTake?.(),
    'resume-chat':()=>window.tgResume?.(),
    'task-for-chat':()=>window.tgTaskForChat?.(),
    'show-placeholder-toast':element=>{
      const key=element.dataset.toast;
      if(Object.hasOwn(toastMessages,key))window.toast?.(toastMessages[key]);
    },
    'filter-tasks':element=>{
      if(['all','overdue','done'].includes(element.dataset.filter))window.filterTasks?.(element.dataset.filter);
    },
    'close-stage':()=>window.closeStageModal?.(),
    'confirm-stage':()=>window.confirmStage?.(),
    'resolve-import-duplicate':element=>{
      if(element.dataset.approved==='true'||element.dataset.approved==='false')window.crmResolveImportDuplicate?.(element.dataset.approved==='true');
    },
    'close-patient-modal':()=>window.closePatientModal?.(),
    'save-patient':()=>window.savePatientCard?.(),
    'forget-session':()=>window.crmForgetSession?.(),
    'restore-session':()=>window.crmRestoreSession?.(),
    'close-login':()=>window.closeTelegramLogin?.(),
    'toggle-registration':()=>window.crmToggleRegistration?.(),
    'login':()=>window.tgLogin?.(),
    'show-audit':()=>window.crmShowAudit?.(),
    'download-staff':()=>window.crmDownloadStaff?.(),
    'save-staff':()=>window.crmSaveStaff?.(),
    'assistant-example':element=>{
      const key=element.dataset.example;
      if(Object.hasOwn(examples,key))window.crmAssistantExample?.(examples[key]);
    },
    'download-availability-template':()=>window.crmDownloadAvailabilityTemplate?.(),
    'import-availability':()=>window.crmImportAvailability?.(),
    'close-assistant':()=>window.crmCloseAssistant?.(),
    'send-assistant':()=>window.crmAssistantSend?.(),
    'close-external-schedule':()=>window.crmCloseExternalSchedule?.(),
    'save-test-bot':()=>window.crmSaveTestBot?.(),
    'activate-test-webhook':()=>window.crmActivateTestWebhook?.(),
    'add-ai-rule':()=>window.crmAiAddRule?.(),
    'preview-ai-settings':()=>window.crmAiPreview?.(),
    'publish-ai-settings':()=>window.crmAiPublish?.(),
    'close-ai-settings':()=>window.crmCloseAiSettings?.(),
    'close-integrations':()=>window.crmCloseIntegrations?.(),
    'save-integrations':()=>window.crmSaveIntegrations?.(),
    'open-task-patient':()=>window.openTaskLinkedPatient?.(),
    'close-task-modal':()=>window.closeTaskModal?.(),
    'save-task':()=>window.saveTask?.(),
    'close-telegram-patient':()=>window.tgClosePatient?.(),
    'save-telegram-patient':()=>window.tgSavePatient?.()
  });
  const closeActions=Object.freeze({
    'close-stage':actions['close-stage'],
    'close-patient-modal':actions['close-patient-modal'],
    'close-staff':()=>window.crmCloseStaff?.(),
    'close-assistant':actions['close-assistant'],
    'close-external-schedule':actions['close-external-schedule'],
    'close-ai-settings':actions['close-ai-settings'],
    'close-integrations':actions['close-integrations'],
    'close-task-modal':actions['close-task-modal'],
    'close-telegram-patient-view':()=>window.tgClosePatientView?.(true),
    'close-telegram-patient':actions['close-telegram-patient']
  });

  document.addEventListener('click',event=>{
    const target=event.target instanceof Element?event.target:event.target?.parentElement;
    if(!target)return;
    const backdrop=target.closest('.modal-bg[data-close-action]');
    if(backdrop&&target===backdrop){
      const action=backdrop.dataset.closeAction;
      if(Object.hasOwn(closeActions,action))closeActions[action]();
      return;
    }
    const control=target.closest('[data-action]');
    if(!control||control.disabled)return;
    const action=control.dataset.action;
    if(Object.hasOwn(actions,action))actions[action](control,event);
  });

  document.addEventListener('input',event=>{
    const target=event.target;
    if(target?.dataset?.inputAction==='patient-search')window.crmPatientSearch?.();
  });
  document.addEventListener('change',event=>{
    const target=event.target;
    if(target?.dataset?.changeAction==='assign-telegram')window.tgAssign?.();
  });
  document.addEventListener('keydown',event=>{
    const target=event.target;
    if(target?.dataset?.keyAction==='save-note-on-enter'&&event.key==='Enter'&&!event.shiftKey){
      event.preventDefault();window.savePatientNote?.();
    }else if(target?.dataset?.keyAction==='login-on-enter'&&event.key==='Enter'){
      event.preventDefault();window.tgLogin?.();
    }
  });
})();
