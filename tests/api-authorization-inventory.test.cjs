'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./test-server.cjs');

const staffId='u_'+'a'.repeat(32),patientId='p_'+'b'.repeat(32),taskId='t_'+'c'.repeat(32);
// Every non-public CRM API method/path is expected to pass the common live
// bearer-session guard before route-specific validation or resource access.
const protectedRoutes=[
 ['GET','/api/auth/me'],['POST','/api/auth/logout'],['POST','/api/auth/password'],['POST','/api/auth/preferences'],
 ['GET','/api/channels'],['GET','/api/manage/integrations'],['PUT','/api/manage/integrations'],['GET','/api/manage/ai-jobs'],['POST','/api/manage/ai-jobs/job_unknown/reconcile'],
 ['GET','/api/manage/telegram/bot'],['POST','/api/manage/telegram/bot'],['DELETE','/api/manage/telegram/bot'],['POST','/api/manage/telegram/bot/rotate'],['POST','/api/manage/telegram/bot/reconcile'],
 ['POST','/api/telegram/test-bot'],['GET','/api/telegram/test-webhook'],['POST','/api/telegram/test-webhook'],
 ['GET','/api/staff'],['GET','/api/manage/staff'],['POST','/api/manage/staff'],['GET','/api/manage/staff-credentials'],
 ['POST','/api/manage/staff-batch'],['POST',`/api/manage/staff/${staffId}`],['DELETE',`/api/manage/staff/${staffId}`],['GET','/api/manage/audit'],
 ['GET','/api/manage/ai-settings'],['POST','/api/manage/ai-settings/preview'],['PUT','/api/manage/ai-settings'],
 ['GET','/api/availability/status'],['POST','/api/manage/availability/import'],['POST','/api/assistant/availability/search'],
 ['GET','/api/external-schedule/catalog'],['GET','/api/external-schedule'],['POST','/api/manage/external-schedule'],
 ['PUT','/api/manage/external-schedule/demo-visit'],['DELETE','/api/manage/external-schedule/demo-visit'],
 ['POST','/api/assistant/command'],['POST','/api/assistant/proposals/confirm'],
 ['GET','/api/manage/overview'],['GET','/api/manage/finance'],['PUT','/api/manage/finance'],
 ['GET','/api/operator/tasks'],['POST',`/api/operator/tasks/${taskId}/complete`],
 ['GET','/api/patients/search?q=clinic'],['GET','/api/manual'],['POST','/api/manual/import'],
 ['PUT',`/api/manual/patients/${patientId}`],['PUT',`/api/manual/tasks/${taskId}`],
 ['GET','/api/telegram/uncertain-sends'],['POST','/api/telegram/uncertain-sends/request_1234567890/review'],
 ['GET','/api/telegram/conversations'],['GET','/api/telegram/conversations/123'],
 ['POST','/api/telegram/conversations/123/assign'],['POST','/api/telegram/conversations/123/patient'],
 ['POST','/api/telegram/conversations/123/send'],['POST','/api/telegram/conversations/123/take'],['POST','/api/telegram/conversations/123/resume']
];

test('the complete protected API route inventory rejects missing and invalid sessions before dispatch',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-api-auth-inventory-')),file=path.join(dir,'state.json');
 const app=createServer({env:{},dataFile:file,fetch:async()=>{throw Error('network_must_not_be_called');}});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
 const root='http://127.0.0.1:'+app.address().port;
 async function status(method,url,authorization){const response=await fetch(root+url,{method,headers:authorization?{authorization}:undefined});return response.status;}
 for(const [method,url] of protectedRoutes){
  assert.equal(await status(method,url),401,`missing session: ${method} ${url}`);
  assert.equal(await status(method,url,'Bearer definitely-not-a-session'),401,`invalid session: ${method} ${url}`);
 }
 assert.equal((await fetch(root+'/health')).status,200,'health is intentionally public');
 assert.equal((await fetch(root+'/api/auth/status')).status,200,'bootstrap status is intentionally public and contains no account data');
});
