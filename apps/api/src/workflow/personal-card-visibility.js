'use strict';
// Display settings only: role-based access remains enforced independently.
const fields=new Set(['name','phone','age','gender','channel','admin','doctor','stage','bonuses','nps','nospam','inclinic','plan','note']);
function validate(change,actor){
  if(!change||typeof change!=='object'||Array.isArray(change)||typeof change.all!=='boolean'||!change.values||typeof change.values!=='object'||Array.isArray(change.values))return 'Проверьте настройки отображения.';
  if(Object.keys(change).some(k=>!['all','values'].includes(k))||Object.entries(change.values).some(([k,v])=>!fields.has(k)||typeof v!=='boolean'))return 'Проверьте настройки отображения.';
  if(actor.role==='administrator'&&['plan','bonuses'].some(k=>Object.hasOwn(change.values,k)))return 'Недостаточно прав для полей плана и бонусов.';
  return '';
}
function apply(actor,reference,change){
  const previous=actor.cardDisplay||{},defaults={...(previous.defaults||{})},overrides={...(previous.overrides||{})};
  if(change.all){Object.assign(defaults,change.values);for(const [id,values] of Object.entries(overrides)){const remaining={...values};for(const key of Object.keys(change.values))delete remaining[key];if(Object.keys(remaining).length)overrides[id]=remaining;else delete overrides[id];}}
  else overrides[reference]={...(overrides[reference]||{}),...change.values};
  actor.cardDisplay={defaults,overrides,revision:(Number.isSafeInteger(previous.revision)?previous.revision:0)+1};
}
module.exports={validate,apply};
