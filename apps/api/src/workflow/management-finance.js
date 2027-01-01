'use strict';
// User-entered aggregate monthly figures only. These are not connected to a
// cash register, MIS or bank and must never be represented as verified facts.
const identity=require('./identity');
const fields=['revenue','expenses','cashBalance','revenuePlan','receiptCount'];
const maxMoney=100000000000000; // kopecks; bounded for safe arithmetic
const periodOk=p=>typeof p==='string'&&/^(?:20\d\d|2100)-(?:0[1-9]|1[0-2])$/.test(p);
function validate(data){
 if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).sort().join(',')!=='expectedVersion,period,values'||!periodOk(data.period)||!Number.isSafeInteger(data.expectedVersion)||data.expectedVersion<0)return 'Проверьте период и версию.';
 const values=data.values;if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).sort().join(',')!==fields.slice().sort().join(','))return 'Проверьте поля финансового отчёта.';
 for(const key of fields){const v=values[key];if(v===null)continue;const max=key==='receiptCount'?100000000:maxMoney;if(!Number.isSafeInteger(v)||Math.abs(v)>max||(key!=='cashBalance'&&v<0))return 'Проверьте суммы и количество чеков.';}
 return '';
}
function calculations(v){
 if(!v)return {operatingResult:null,planDifference:null,planDifferencePercent:null,averageReceipt:null};
 const result=v.revenue!==null&&v.expenses!==null?v.revenue-v.expenses:null;
 const difference=v.revenue!==null&&v.revenuePlan!==null?v.revenue-v.revenuePlan:null;
 return {operatingResult:result,planDifference:difference,planDifferencePercent:difference!==null&&v.revenuePlan>0?Math.round(difference/v.revenuePlan*10000)/100:null,averageReceipt:v.revenue!==null&&v.receiptCount>=5?Math.round(v.revenue/v.receiptCount):null};
}
function summary(calculated){const lines=[];if(calculated.operatingResult!==null)lines.push(calculated.operatingResult>0?'Выручка больше расходов.':calculated.operatingResult<0?'Расходы превышают выручку.':'Выручка равна расходам.');if(calculated.planDifference!==null)lines.push(calculated.planDifference>0?'Выручка выше плана.':calculated.planDifference<0?'Выручка ниже плана.':'План выручки выполнен точно.');if(!lines.length)lines.push('Недостаточно данных для сравнения.');lines.push('Причины отклонений не установлены: данные о причинах не подключены.');return lines;}
function read(state,period){if(!periodOk(period))return {status:400,error:'Проверьте период.'};const record=state.managementFinance?.[period]||null,calculated=calculations(record?.values||null);return {status:200,data:{period,version:record?.version||0,values:record?.values||null,updatedAt:record?.updatedAt||null,source:'manual_aggregate',calculated,summary:summary(calculated)}};}
function save(state,data,actor){const issue=validate(data);if(issue)return {status:400,error:issue};const old=state.managementFinance?.[data.period];if((old?.version||0)!==data.expectedVersion)return {status:409,error:'Отчёт изменился. Скопируйте введённые значения и откройте период заново.'};if(!old&&Object.keys(state.managementFinance||{}).length>=1200)return {status:429,error:'Превышен лимит отчётов.'};state.managementFinance||={};state.managementFinance[data.period]={version:data.expectedVersion+1,values:{...data.values},updatedAt:new Date().toISOString()};identity.audit(state,actor,'management_finance_updated','finance_period',data.period);return read(state,data.period);}
module.exports={validate,read,save,calculations};
