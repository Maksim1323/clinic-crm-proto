'use strict';
// Legacy single-clinic login label only. It does not implement tenant isolation.
function normalize(value){
 if(typeof value!=='string'||value.length>120||/[\x00-\x1f\x7f]/.test(value))return '';
 return value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru-RU');
}
function clinicName(env){
 const name=env.CRM_CLINIC_NAME===undefined?'Клиника':env.CRM_CLINIC_NAME;
 if(typeof name!=='string'||!normalize(name))throw Error('invalid_clinic_name');return name.trim();
}
// Missing field remains accepted by the legacy API for old clients. Never use
// this compatibility rule for multi-clinic authentication or authorization.
function matchesRequired(provided,expected){return !!normalize(provided)&&normalize(provided)===normalize(expected);}
function matchesLegacy(provided,expected){return provided===undefined||matchesRequired(provided,expected);}
module.exports={clinicName,matchesLegacy,matchesRequired};
