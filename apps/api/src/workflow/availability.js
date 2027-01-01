'use strict';

const CSV_HEADERS=Object.freeze(['doctor','service','clinic','date','start','end','timezone']);
const MAX_CSV_BYTES=512*1024;
const MAX_ROWS=1000;
const MAX_RANGE_DAYS=31;
const STALE_AFTER_MS=24*60*60*1000;
const norm=value=>String(value||'').normalize('NFKC').toLocaleLowerCase('ru-RU').replaceAll('ё','е').replace(/\s+/g,' ').trim();

class AvailabilityError extends Error {
  constructor(message,code='invalid_availability'){super(message);this.name='AvailabilityError';this.code=code;}
}
function fail(message,code){throw new AvailabilityError(message,code);}
function validDate(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const d=new Date(value+'T00:00:00.000Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===value;
}
function timeMinutes(value){
  if(typeof value!=='string'||!/^\d{2}:\d{2}$/.test(value))return null;
  const [hour,minute]=value.split(':').map(Number);if(hour>23||minute>59)return null;return hour*60+minute;
}
function validTimezone(value){
  if(typeof value!=='string'||value.length>80)return false;
  try{new Intl.DateTimeFormat('en-US',{timeZone:value}).format(new Date(0));return true;}catch(_){return false;}
}
function parseCsv(text){
  if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>MAX_CSV_BYTES||text.includes('\u0000'))fail('CSV отсутствует или превышает допустимый размер.');
  const input=text.replace(/^\uFEFF/,'');if(!input.trim())fail('CSV-файл пуст.');
  const records=[];let row=[],field='',quoted=false,afterQuote=false;
  for(let i=0;i<input.length;i++){
    const ch=input[i];
    if(quoted){
      if(ch==='"'){if(input[i+1]==='"'){field+='"';i++;}else{quoted=false;afterQuote=true;}}
      else field+=ch;
      continue;
    }
    if(afterQuote&&ch!==','&&ch!=='\r'&&ch!=='\n'&&!/\s/.test(ch))fail('Некорректный CSV: символ после кавычки.');
    if(ch==='"'){if(field.trim())fail('Некорректный CSV: кавычка внутри поля.');field='';quoted=true;afterQuote=false;continue;}
    if(ch===','){row.push(field.trim());field='';afterQuote=false;continue;}
    if(ch==='\r'||ch==='\n'){
      if(ch==='\r'&&input[i+1]==='\n')i++;
      row.push(field.trim());field='';afterQuote=false;
      if(row.some(cell=>cell!==''))records.push(row);
      row=[];if(records.length>MAX_ROWS+1)fail('В CSV слишком много строк.');
      continue;
    }
    if(afterQuote&&/\s/.test(ch))continue;
    field+=ch;
  }
  if(quoted)fail('Некорректный CSV: незакрытая кавычка.');
  row.push(field.trim());if(row.some(cell=>cell!==''))records.push(row);
  if(records.length<2)fail('В CSV нет строк расписания.');
  if(records.length-1>MAX_ROWS)fail('В CSV слишком много строк.');
  const headers=records[0].map(value=>value.toLowerCase());
  if(new Set(headers).size!==headers.length||headers.length!==CSV_HEADERS.length||CSV_HEADERS.some(key=>!headers.includes(key)))fail('Неверные столбцы. Используйте шаблон CSV без данных пациентов.');
  const indexes=Object.fromEntries(CSV_HEADERS.map(key=>[key,headers.indexOf(key)]));
  if(records.slice(1).some(record=>record.length!==headers.length))fail('В одной из строк неверное количество столбцов.');
  return records.slice(1).map((record,index)=>{
    const value=Object.fromEntries(CSV_HEADERS.map(key=>[key,record[indexes[key]]]));
    return normalizeRow(value,index+2);
  });
}
function normalizeRow(value,line){
  const limits={doctor:100,service:120,clinic:120,timezone:80};
  for(const key of Object.keys(limits)){
    const item=value[key];
    if(typeof item!=='string'||!item.trim()||item.length>limits[key]||/[\x00-\x1f\x7f]/.test(item)||/^[=+@-]/.test(item.normalize('NFKC').trim()))fail(`Строка ${line}: проверьте поле ${key}.`);
  }
  if(!validDate(value.date))fail(`Строка ${line}: дата должна быть в формате YYYY-MM-DD.`);
  const start=timeMinutes(value.start),end=timeMinutes(value.end);
  if(start===null||end===null||end<=start||end-start<5)fail(`Строка ${line}: проверьте время начала и окончания.`);
  if(!validTimezone(value.timezone))fail(`Строка ${line}: укажите действующий часовой пояс IANA.`);
  return {doctor:value.doctor.trim(),service:value.service.trim(),clinic:value.clinic.trim(),date:value.date,start:value.start,end:value.end,timezone:value.timezone.trim()};
}
function ensureNoConflicts(rows){
  const sorted=rows.slice().sort((a,b)=>`${norm(a.clinic)}\0${norm(a.doctor)}\0${a.date}\0${a.start}`.localeCompare(`${norm(b.clinic)}\0${norm(b.doctor)}\0${b.date}\0${b.start}`));
  for(let i=1;i<sorted.length;i++){
    const a=sorted[i-1],b=sorted[i];
    if(norm(a.clinic)===norm(b.clinic)&&norm(a.doctor)===norm(b.doctor)&&a.date===b.date&&timeMinutes(b.start)<timeMinutes(a.end))fail('В файле есть пересекающиеся окна одного врача. Проверьте экспорт; импорт не выполнен.');
  }
}
function localDateTimeAt(now,timezone){
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now));
  const data=Object.fromEntries(parts.map(part=>[part.type,part.value]));
  return {date:`${data.year}-${data.month}-${data.day}`,minute:Number(data.hour)*60+Number(data.minute)};
}
function status(state,now=Date.now()){
  const schedule=state?.manualAvailability;
  if(!schedule||schedule.source!=='manual_csv'||!Array.isArray(schedule.rows)||!Number.isFinite(Date.parse(schedule.importedAt||'')))return {source:'none',rowCount:0,importedAt:null,stale:true,staleAfterMs:STALE_AFTER_MS};
  const importedAt=Date.parse(schedule.importedAt),age=now-importedAt;
  return {source:'manual_csv',rowCount:schedule.rows.length,importedAt:schedule.importedAt,stale:age<0||age>STALE_AFTER_MS,staleAfterMs:STALE_AFTER_MS};
}
function importCsv(state,text,actor,now=Date.now()){
  if(!state||typeof state!=='object'||actor?.role!=='manager'||!actor?.id)fail('Нужен авторизованный управляющий.','forbidden');
  const rows=parseCsv(text);ensureNoConflicts(rows);
  state.manualAvailability={source:'manual_csv',version:(state.manualAvailability?.version||0)+1,importedAt:new Date(now).toISOString(),importedById:actor.id,rows};
  return status(state,now);
}
function validateSearch(query){
  if(!query||typeof query!=='object'||Array.isArray(query))fail('Укажите период и параметры поиска.');
  const {from,to}=query;
  if(!validDate(from)||!validDate(to)||from>to)fail('Укажите корректный период в формате YYYY-MM-DD.');
  const span=(Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/86400000+1;
  if(span>MAX_RANGE_DAYS)fail(`Период поиска не должен превышать ${MAX_RANGE_DAYS} дней.`);
  const filters={from,to};
  for(const key of ['doctor','service','clinic']){
    const value=query[key]??'';if(typeof value!=='string'||value.length>120||/[\x00-\x1f\x7f]/.test(value))fail(`Проверьте фильтр ${key}.`);
    filters[key]=norm(value);
  }
  return filters;
}
function search(state,query,now=Date.now()){
  const filters=validateSearch(query),meta=status(state,now);
  if(meta.source==='none')return {status:'unavailable',reason:'not_uploaded',...meta,slots:[],truncated:false};
  if(meta.stale)return {status:'unavailable',reason:'stale',...meta,slots:[],truncated:false};
  const schedule=state.manualAvailability;
  const matches=schedule.rows.filter(row=>{
    const localNow=localDateTimeAt(now,row.timezone);
    if(row.date<filters.from||row.date>filters.to||row.date<localNow.date||(row.date===localNow.date&&timeMinutes(row.start)<=localNow.minute))return false;
    if(filters.doctor&&!norm(row.doctor).includes(filters.doctor))return false;
    if(filters.service&&!norm(row.service).includes(filters.service))return false;
    if(filters.clinic&&!norm(row.clinic).includes(filters.clinic))return false;
    return true;
  }).sort((a,b)=>`${a.date}\0${a.start}\0${a.doctor}\0${a.service}`.localeCompare(`${b.date}\0${b.start}\0${b.doctor}\0${b.service}`));
  return {status:'ok',reason:'',source:meta.source,importedAt:meta.importedAt,stale:false,staleAfterMs:STALE_AFTER_MS,slots:matches.slice(0,50),truncated:matches.length>50};
}
module.exports={CSV_HEADERS,MAX_CSV_BYTES,MAX_ROWS,MAX_RANGE_DAYS,STALE_AFTER_MS,AvailabilityError,parseCsv,importCsv,status,search,validDate,validTimezone};
