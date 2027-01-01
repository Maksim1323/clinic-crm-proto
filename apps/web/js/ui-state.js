/* Per-tab recovery for navigation and unsaved UI text. Never store credentials. */
(() => {
 const key='cliniccrm.ui-state.v1';let ready=false,restoring=false,epoch=0,storageWarned=false;
 const el=id=>document.getElementById(id);
 const protectedFields=new Set(['pf-plan','pf-bonuses','pf-show-plan','pf-show-bonuses','tg-pf-plan','tg-pf-bonuses','tg-pf-show-plan','tg-pf-show-bonuses']);
 function allowed(node,container){return node.id&&container.contains(node)&&['INPUT','SELECT','TEXTAREA'].includes(node.tagName)&&!['password','hidden','file'].includes(node.type)&&!(window.crmUser?.role==='administrator'&&protectedFields.has(node.id));}
 function fields(id){const parent=el(id),result={};if(!parent)return result;for(const node of parent.querySelectorAll('input,select,textarea')){if(!allowed(node,parent))continue;result[node.id]=node.type==='checkbox'?node.checked:node.value;}return result;}
 function apply(id,values){const parent=el(id);if(!parent||!values||typeof values!=='object'||Array.isArray(values))return;for(const [id,value] of Object.entries(values)){const node=el(id);if(!node||!allowed(node,parent))continue;if(node.type==='checkbox'){if(typeof value==='boolean')node.checked=value;}else if(typeof value==='string'&&value.length<=12000){if(node.tagName==='SELECT'&&value&&!Array.from(node.options).some(o=>o.value===value))node.add(new Option('Ранее выбранное значение недоступно',value));node.value=value;}}}
 function clear(){ready=false;restoring=false;++epoch;try{sessionStorage.removeItem(key);}catch(_){}}
 function capture(){if(!ready||restoring||!window.crmUser)return;try{const data={version:1,userId:window.crmUser.id,role:window.crmUser.role,manual:window.crmCaptureManualUi(),telegram:window.crmCaptureTelegramUi(),assistant:el('assistant-input')?.value||'',assistantOpen:el('crm-assistant-modal')?.classList.contains('open')||false,assistantDrafts:window.crmCaptureAssistantDrafts?.()||[],staff:window.crmCaptureStaffUi?.()||null,ai:window.crmCaptureAiUi?.()||null};sessionStorage.setItem(key,JSON.stringify(data));}catch(_){try{sessionStorage.removeItem(key);}catch(__){}if(!storageWarned){storageWarned=true;toast('Браузер не может сохранить черновик для обновления страницы.');}}}
 function startFresh(){clear();ready=true;capture();}
 async function restore(){
  let data;try{data=JSON.parse(sessionStorage.getItem(key)||'null');}catch(_){data=null;}
  if(!data){ready=true;capture();return;}
  if(data.version!==1||data.userId!==window.crmUser?.id||data.role!==window.crmUser?.role){clear();ready=true;capture();return;}
  const myEpoch=epoch,userId=window.crmUser.id;restoring=true;
  const valid=()=>myEpoch===epoch&&window.crmUser?.id===userId;
  try{
   if(document.readyState==='loading')await new Promise(resolve=>document.addEventListener('DOMContentLoaded',resolve,{once:true}));if(!valid())return;
   const tgOk=await window.crmRestoreTelegramUi(data.telegram);if(!valid())return;if(!tgOk)throw Error('Не удалось открыть сохранённый диалог.');
   if(!window.crmRestoreManualUi(data.manual,!!data.telegram?.selected))throw Error('Не удалось открыть сохранённую карточку или задачу.');if(!valid())return;
   if(data.staff&&window.crmUser.role==='manager')await window.crmRestoreStaffUi?.(data.staff);if(!valid())return;
   if(data.ai&&window.crmUser.role==='manager')await window.crmRestoreAiUi?.(data.ai);if(!valid())return;
   if(data.assistantOpen&&window.crmOpenAssistant)window.crmOpenAssistant();window.crmRestoreAssistantDrafts?.(data.assistantDrafts);if(typeof data.assistant==='string')el('assistant-input').value=data.assistant;
   ready=true;
  }catch(_){if(valid()){ready=false;const msg='Не удалось восстановить открытый экран; новые черновики пока не сохраняются. Обновите страницу и попробуйте снова.';el('tg-status').textContent=msg;toast(msg);}}
  finally{if(myEpoch===epoch){restoring=false;if(ready)capture();}}
 }
 const relevant=target=>target&&(['msg-input','tg-input','assistant-input','staff-name','staff-role'].includes(target.id)||!!target.closest?.('#crm-staff-list select')||['patient-modal','task-modal','tg-patient-modal','crm-ai-modal','crm-assistant-modal'].some(id=>el(id)?.contains(target)));
 for(const event of ['input','change'])document.addEventListener(event,e=>{if(relevant(e.target)&&e.target.type!=='password')capture();});
 document.addEventListener('click',()=>setTimeout(capture,0));window.addEventListener('pagehide',capture);
 const observer=new MutationObserver(()=>capture());for(const node of document.querySelectorAll('.view,.modal-bg'))observer.observe(node,{attributes:true,attributeFilter:['class']});
 window.crmUiState={fields,apply,clear,capture,startFresh,restore};
})();
