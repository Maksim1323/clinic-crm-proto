'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');
const {createServer}=require('./test-server.cjs');
const scheduleApi=require('../src/integrations/external-schedule');

function fakeExternalApi(){
 const catalog=scheduleApi.catalogForClient(),days=Array.from({length:23},(_,index)=>{const date=new Date(Date.UTC(2026,11,8+index)).toISOString().slice(0,10),closed=new Date(date+'T00:00:00.000Z').getUTCDay()===0;return {date,closed,staff:closed?[]:catalog.employees.map((employee,staffIndex)=>({id:employee.id,break:{start:staffIndex%2?780:720,end:(staffIndex%2?780:720)+60},visits:[]}))};});
 let state={days};state.days[0].staff[0].visits.push({id:'visit-demo-1',start:480,end:505,si:0,ui:0,patient:'P-DEMO-KEEP'});let next=1;const calls=[];
 return {calls,fetch:async(url,options={})=>{
  const target=new URL(url),method=options.method||'GET';calls.push({method,url:target.href,body:options.body?JSON.parse(options.body):null});
  const path=target.pathname.replace('/api/external-schedule','').replace(/^\//,'');
  if(method==='GET'&&!path)return new Response(JSON.stringify(state),{status:200,headers:{'content-type':'application/json'}});
  if(method==='POST'&&!path){const body=JSON.parse(options.body),sub=scheduleApi.catalogForClient().employees.find(item=>item.id===body.employeeId)?.services[body.si]?.subServices[body.ui],shift=state.days.find(day=>day.date===body.date)?.staff.find(item=>item.id===body.employeeId);if(!sub||!shift)return new Response('{"error":"invalid"}',{status:422});const id='ui-created-'+next++;shift.visits.push({id,patient:body.patient,start:body.start,end:body.start+sub.durationMinutes,si:body.si,ui:body.ui});return new Response(JSON.stringify({days:state.days,id}),{status:201,headers:{'content-type':'application/json'}});}
  if(path&&method==='DELETE'){const id=decodeURIComponent(path);for(const day of state.days)for(const shift of day.staff)shift.visits=shift.visits.filter(visit=>visit.id!==id);return new Response(JSON.stringify({days:state.days}),{status:200,headers:{'content-type':'application/json'}});}
  return new Response('{"error":"not found"}',{status:404,headers:{'content-type':'application/json'}});
 }};
}

test('UI внешнего расписания создаёт только демо-запись и никогда не показывает patient-коды',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-external-schedule-ui-')),key='setup-token-at-least-24-characters',hook='webhook-secret-at-least-24-characters',upstream=fakeExternalApi();
 const app=createServer({env:{ADMIN_TOKEN:key,TELEGRAM_WEBHOOK_SECRET:hook,AI_AUTO_REPLY:'false'},dataFile:path.join(dir,'state.json'),fetch:async()=>{throw Error('unexpected application fetch');},externalScheduleDependencies:{fetch:upstream.fetch}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});const root='http://127.0.0.1:'+app.address().port;
 class Local extends ResourceLoader{fetch(url,options){return url.startsWith(root+'/')?super.fetch(url,options):null;}}
 const errors=[],virtualConsole=new VirtualConsole();virtualConsole.on('jsdomError',error=>errors.push(error.message));
 const dom=await JSDOM.fromURL(root+'/',{resources:new Local(),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole,beforeParse(window){window.fetch=(url,options)=>fetch(new URL(url,root),options);window.confirm=()=>true;}});t.after(()=>dom.window.close());
 const w=dom.window,d=w.document;await new Promise(resolve=>w.addEventListener('load',resolve));
 async function wait(predicate){for(let i=0;i<300;i++){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('не дождались состояния внешнего расписания');}
 await wait(()=>d.getElementById('bootstrap-key-wrap').style.display!=='none');
 d.getElementById('tg-admin-token').value=key;d.getElementById('crm-login-name').value='Управляющий';d.getElementById('crm-login-username').value='manager';d.getElementById('crm-login-password').value='Strongpass123456';await w.tgLogin();assert.equal(w.crmUser.role,'manager');
 w.crmOpenExternalSchedule();await wait(()=>d.getElementById('external-schedule-date').options.length===23);
 const modal=d.getElementById('external-schedule-modal');assert.equal(modal.classList.contains('open'),true);assert.equal(modal.textContent.includes('P-DEMO-KEEP'),false);assert.equal(modal.textContent.includes('CRM-'),false);
 d.getElementById('external-schedule-new').click();assert.equal(d.getElementById('external-schedule-editor').hidden,false);assert.equal(d.getElementById('external-schedule-start').value,'08:25');
 assert.equal([...modal.querySelectorAll('input')].some(input=>/patient|phone|name/i.test(input.id+' '+input.name)),false,'форма не содержит полей реального пациента');
 const save=d.getElementById('external-schedule-save');assert.equal(save.disabled,false);save.click();
 await wait(()=>upstream.calls.some(call=>call.method==='POST'));
 await wait(()=>d.getElementById('external-schedule-feedback').textContent.includes('Запись создана'));
 const post=upstream.calls.find(call=>call.method==='POST');assert.deepEqual(Object.keys(post.body).sort(),['date','employeeId','patient','si','start','ui']);assert.match(post.body.patient,/^DEMO-[a-f0-9]{24}$/);assert.equal(post.body.name,undefined);assert.equal(post.body.phone,undefined);
 assert.equal(modal.textContent.includes(post.body.patient),false);assert.equal(modal.textContent.includes('P-DEMO-KEEP'),false);assert.match(modal.textContent,/Лечение поверхностного кариеса/);
 w.crmCloseExternalSchedule();w.tgLogout();await new Promise(resolve=>setTimeout(resolve,50));assert.deepEqual(errors,[]);
});
