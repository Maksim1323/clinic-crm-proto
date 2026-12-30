'use strict';
// Explicit injection on disposable JSON state only. Production startup cannot
// choose this mode; this does not migrate any real database or backups.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('./telegram-user-test-support.cjs');
test('hash-only experiment rejects database and ordinary startup',()=>{
 assert.throws(()=>createServer({env:{DATABASE_URL:'postgresql://example.invalid/production'},dataFile:'/tmp/unused',testHashOnlyPasswords:true}),/hash_only_test_requires_disposable_file/);
 assert.throws(()=>createServer({env:{},testHashOnlyPasswords:true}),/hash_only_test_requires_disposable_file/);
 assert.throws(()=>createServer({env:{RENDER:'true'},dataFile:'/tmp/unused',testHashOnlyPasswords:true}),/hash_only_test_requires_disposable_file/);
});
test('hash-only mode keeps logins, prevents recovery and never writes new reversible passwords',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crm-hash-only-')),file=path.join(dir,'state.json');let app;
 async function start(testHashOnlyPasswords){app=createServer({env:{ADMIN_TOKEN:'setup-token-at-least-24-characters',STAFF_PASSWORD_VAULT_KEY:'1a'.repeat(32)},dataFile:file,testHashOnlyPasswords});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));}
 async function stop(){await new Promise(r=>app.close(r));}t.after(async()=>{if(app?.listening)await stop();fs.rmSync(dir,{recursive:true,force:true});});
 async function req(url,method='GET',data,token){const res=await fetch('http://127.0.0.1:'+app.address().port+url,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:res.status,data:await res.json()};}
 await start(false);let boss=(await req('/api/auth/bootstrap','POST',{setupToken:'setup-token-at-least-24-characters',name:'Тест',login:'boss',password:'manager-test-pass'})).data.token;
 const old=(await req('/api/manage/staff','POST',{name:'А',login:'old_staff',role:'administrator',password:'old-example-pass'},boss)).data.user;
 const original=JSON.parse(fs.readFileSync(file));assert(original.staffPasswordVault.entries[old.id]);await stop();await start(true);
 assert.equal((await req('/api/auth/login','POST',{login:'old_staff',password:'old-example-pass'})).status,200);
 let exportResult=await req('/api/manage/staff-credentials','GET',null,boss);assert.equal(exportResult.status,200);assert.equal(exportResult.data.hashOnlyPasswords,true);assert.equal(exportResult.data.users[0].exportPassword,null);
 let state=JSON.parse(fs.readFileSync(file));assert.deepEqual(state.staffPasswordVault.entries[old.id],original.staffPasswordVault.entries[old.id],'old reversible data is preserved pending separate authorized migration');
 assert.equal((await req('/api/manage/staff/'+old.id,'POST',{password:'replacement-pass'},boss)).status,200);state=JSON.parse(fs.readFileSync(file));assert(!state.staffPasswordVault.entries[old.id]);assert.equal((await req('/api/auth/login','POST',{login:'old_staff',password:'old-example-pass'})).status,401);const staff=(await req('/api/auth/login','POST',{login:'old_staff',password:'replacement-pass'})).data.token;assert(staff);
 const payload={requestId:'a'.repeat(32),changes:[],create:{name:'Б',login:'new_staff',role:'curator',password:'new-example-pass'}};let made=await req('/api/manage/staff-batch','POST',payload,boss);assert.equal(made.status,200);assert.equal((await req('/api/manage/staff-batch','POST',payload,boss)).data.created.id,made.data.created.id);
 assert.equal((await req('/api/auth/password','POST',{currentPassword:'replacement-pass',newPassword:'personal-new-pass'},staff)).status,200);assert.equal((await req('/api/auth/me','GET',null,staff)).status,401);assert.equal((await req('/api/auth/login','POST',{login:'old_staff',password:'personal-new-pass'})).status,200);
 state=JSON.parse(fs.readFileSync(file));assert(!state.staffPasswordVault.entries[old.id]);assert(!state.staffPasswordVault.entries[made.data.created.id]);for(const plain of ['manager-test-pass','old-example-pass','replacement-pass','new-example-pass','personal-new-pass'])assert(!JSON.stringify(state).includes(plain));assert.equal((await req('/api/manage/staff-credentials','GET',null,boss)).data.users.every(x=>x.exportPassword===null),true);
 await stop();await start(true);assert.equal((await req('/api/auth/login','POST',{login:'new_staff',password:'new-example-pass'})).status,200);assert.equal((await req('/api/auth/login','POST',{login:'old_staff',password:'personal-new-pass'})).status,200);
});
