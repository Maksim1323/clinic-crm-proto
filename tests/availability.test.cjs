'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const availability=require('../apps/api/src/workflow/availability');
const relationalState=require('../apps/api/src/storage/relational-state');

const headers=availability.CSV_HEADERS;
const row=(overrides={})=>({doctor:'Доктор Иванов',service:'Чистка зубов',clinic:'Центр',date:'2026-12-09',start:'09:30',end:'10:00',timezone:'Europe/Berlin',...overrides});
function csv(rows,columns=headers){
 const quote=value=>{const text=String(value);return /[",\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;};
 return [columns.join(','),...rows.map(item=>columns.map(key=>quote(item[key]??'')).join(','))].join('\r\n');
}
const actor={id:'u_'+'a'.repeat(32),name:'Управляющий',role:'manager'};
const now=Date.parse('2026-12-09T08:15:00.000Z'); // 09:15 in Europe/Berlin.

test('ручная выгрузка валидируется, ищется и скрывает уже начавшиеся окна',()=>{
 const state={};
 const rows=[
  row({start:'09:00',end:'09:30'}),
  row({doctor:'Доктор, Иванов',start:'09:30',end:'10:00'}),
  row({service:'Лечение каналов',date:'2026-12-10',start:'10:00',end:'10:45'})
 ];
 const meta=availability.importCsv(state,csv(rows),actor,now);
 assert.equal(meta.source,'manual_csv');assert.equal(meta.rowCount,3);assert.equal(meta.stale,false);
 const found=availability.search(state,{from:'2026-12-09',to:'2026-12-10',doctor:'иванов',clinic:'ЦЕНТР'},now);
 assert.equal(found.status,'ok');assert.equal(found.slots.length,2);assert.deepEqual(found.slots.map(x=>x.date+' '+x.start),['2026-12-09 09:30','2026-12-10 10:00']);
 const service=availability.search(state,{from:'2026-12-09',to:'2026-12-09',service:'ЧИСТКА'},now);
 assert.equal(service.slots.length,1);assert.equal(service.slots[0].doctor,'Доктор, Иванов');
 const later=availability.search(state,{from:'2026-12-09',to:'2026-12-10'},Date.parse('2026-12-09T09:45:00.000Z'));
 assert.deepEqual(later.slots.map(x=>x.date),['2026-12-10'],'сегодняшние окна с уже прошедшим временем не выдаются');
});

test('ручная выгрузка сохраняется в совместимом реляционном состоянии',()=>{
 const source={updates:[],conversations:{},sends:{},jobs:[],manualAvailability:{source:'manual_csv',version:1,importedAt:new Date(now).toISOString(),importedById:actor.id,rows:[row()]},manualTasks:{}};
 assert.deepEqual(relationalState.join(relationalState.split(source)),source);
});

test('отсутствующая и устаревшая выгрузка не выдаются за доступность',()=>{
 const empty={};assert.equal(availability.status(empty,now).source,'none');
 assert.equal(availability.search(empty,{from:'2026-12-09',to:'2026-12-09'},now).reason,'not_uploaded');
 const state={};availability.importCsv(state,csv([row()]),actor,now);
 const staleNow=now+availability.STALE_AFTER_MS+1;
 assert.equal(availability.status(state,staleNow).stale,true);
 const result=availability.search(state,{from:'2026-12-09',to:'2026-12-10'},staleNow);
 assert.equal(result.status,'unavailable');assert.equal(result.reason,'stale');assert.deepEqual(result.slots,[]);
});

test('импорт отклоняет конфликтующие интервалы, patient-колонки и формулы',()=>{
 const state={};
 const overlaps=[row(),row({doctor:'ДОКТОР ИВАНОВ',service:'Другая услуга',start:'09:45',end:'10:15'})];
 assert.throws(()=>availability.importCsv(state,csv(overlaps),actor,now),/пересекающиеся окна/);
 assert.equal(state.manualAvailability,undefined,'отклонённый импорт не меняет прежнее расписание');
 assert.throws(()=>availability.importCsv(state,csv([row()],['doctor','service','clinic','patient','date','start','end']),actor,now),/Неверные столбцы/);
 assert.throws(()=>availability.importCsv(state,csv([row({doctor:'-cmd|calc'})]),actor,now),/проверьте поле doctor/);
 assert.throws(()=>availability.importCsv(state,csv([row({start:'10:00',end:'09:00'})]),actor,now),/проверьте время/);
});

test('импорт и поиск ограничены размером и корректным диапазоном',()=>{
 assert.throws(()=>availability.parseCsv('x'.repeat(availability.MAX_CSV_BYTES+1)),/превышает допустимый размер/);
 assert.throws(()=>availability.importCsv({},csv([row()]),{},now),/авторизованный управляющий/);
 assert.throws(()=>availability.importCsv({},csv([row()]),{id:'u_'+'b'.repeat(32),role:'administrator'},now),/авторизованный управляющий/);
 const state={};availability.importCsv(state,csv([row()]),actor,now);
 assert.throws(()=>availability.search(state,{from:'2026-12-01',to:'2027-01-01'},now),/не должен превышать/);
 assert.throws(()=>availability.search(state,{from:'2026-02-30',to:'2026-03-01'},now),/корректный период/);
 const many=Array.from({length:51},(_,index)=>row({doctor:'Доктор '+index,date:'2026-12-10',start:'10:00',end:'10:30'}));
 const capped={};availability.importCsv(capped,csv(many),actor,now);const result=availability.search(capped,{from:'2026-12-10',to:'2026-12-10'},now);assert.equal(result.slots.length,50);assert.equal(result.truncated,true);
 assert.throws(()=>availability.parseCsv(csv(Array.from({length:availability.MAX_ROWS+1},(_,index)=>row({doctor:'Доктор '+index,date:'2026-12-10',start:'10:00',end:'10:30'})))),/слишком много строк/);
});
