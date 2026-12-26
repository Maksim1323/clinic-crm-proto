'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{Pool}=require('pg');
const {openExperimentalStore}=require('../src/storage/experimental-organization-store');
const url=process.env.TEST_ORGANIZATION_DATABASE_URL;
const other='org_0123456789abcdef0123456789abcdef';
const sample=()=>({updates:[123],conversations:{'42':{messages:[{text:'первый бот'}]}},sends:{},jobs:[],staffUsers:{u:{login:'test',password:{hash:'synthetic'}}},manualPatients:{same:{name:'one'}},unknown:{nested:[1,2]}});
test('experimental storage refuses all non-designated databases and external addresses',()=>{
 for(const url of ['postgresql://localhost/prod','postgresql://example.com/crm_org_test','postgresql://127.0.0.1/crm_org_test?host=example.com','bad'])assert.throws(()=>openExperimentalStore(url),/experimental_database_only/);
});
test('isolated PostgreSQL: two organization states survive restarts, concurrent updates and rollback',{skip:!url},async t=>{
 // Guard is evaluated before any connection; tests only drop the experimental
 // schema in the fixed, local, dedicated crm_org_test database.
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();
 const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(async()=>{await store.close();await pool.end();});
 const one=sample(),copy=structuredClone(one);await store.create('first','Первая',one);assert.deepEqual(one,copy);
 const two={updates:[123],conversations:{'42':{messages:[{text:'второй бот'}]}},sends:{},jobs:[],manualPatients:{same:{name:'two'}},counter:0};await store.create(other,'Вторая',two);
 await assert.rejects(store.create('first','Повтор',two),/duplicate key/);
 await Promise.all(Array.from({length:30},()=>store.transact(other,s=>{s.counter++;})));
 assert.equal(await store.transact(other,s=>s.counter),30);
 await assert.rejects(store.transact(other,s=>{s.counter=999;throw Error('abort')}),/abort/);
 assert.equal(await store.transact(other,s=>s.counter),30);
 await assert.rejects(store.transact(other,async s=>{s.counter=999}),/async_transaction_forbidden/);
 assert.deepEqual(await store.transact('first',s=>structuredClone(s)),copy);
 assert.equal(await store.transact(other,s=>s.conversations['42'].messages[0].text),'второй бот');
 await assert.rejects(store.transact('org_ffffffffffffffffffffffffffffffff',()=>{}),/organization_not_found/);
 const reopened=openExperimentalStore(url);await reopened.ready;try{assert.deepEqual(await reopened.transact('first',s=>structuredClone(s)),copy);assert.equal(await reopened.transact(other,s=>s.counter),30);}finally{await reopened.close();}
 // Oversized JSONB integer must not silently round and overwrite the source.
 await pool.query("UPDATE crm_org_experiment.organizations SET payload=jsonb_set(payload,'{unrepresentable}','9007199254740993'::jsonb) WHERE id='first'");
 await assert.rejects(store.transact('first',()=>{}),/roundtrip_mismatch/);
 assert.equal((await pool.query("SELECT payload->>'unrepresentable' n FROM crm_org_experiment.organizations WHERE id='first'")).rows[0].n,'9007199254740993');
});

test('isolated PostgreSQL: transactional legacy cutover fences old writers and preserves complete state',{skip:!url},async t=>{
 const relational=require('../src/storage/relational-state');
 const {openTransactionStore}=require('../src/storage/transaction-store');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();
 const pool=new Pool({connectionString:url,max:5});t.after(()=>pool.end());
 // This dedicated local test database is disposable; never use on Render.
 await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.query('DROP SCHEMA IF EXISTS crm_v2 CASCADE');await pool.query('DROP TABLE IF EXISTS clinic_state');
 const legacy=openTransactionStore({databaseUrl:url});await legacy.ready;t.after(()=>legacy.close());
 const seed=sample();seed.staffSessions={sessionhash:{userId:'u',expiresAt:1234567890000}};seed.staffPasswordVault={entries:{u:{ciphertext:'synthetic'}}};seed.audit=[{action:'synthetic'}];seed.jobs=[{id:'old-job',stage:'queued'}];seed.futureField={dontDelete:true};
 await legacy.transact(s=>Object.assign(s,structuredClone(seed)));
 const org=openExperimentalStore(url);await org.ready;t.after(()=>org.close());
 // Inconsistent mirrors must not be migrated or overwrite the original.
 const prior=(await pool.query("SELECT payload FROM crm_v2.users WHERE record_key='u'")).rows[0].payload;
 await pool.query("UPDATE crm_v2.users SET payload=jsonb_set(payload,'{login}',to_jsonb('tampered'::text)) WHERE record_key='u'");
 await assert.rejects(org.migrateLegacy(),/inconsistent_source/);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,seed);
 await pool.query("UPDATE crm_v2.users SET payload=$1::jsonb WHERE record_key='u'",[JSON.stringify(prior)]);
 // A failed copy must roll back the fence and target along with the transaction.
 await pool.query("CREATE FUNCTION crm_org_experiment.reject_copy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test_copy_failure'; END $$");
 await pool.query('CREATE TRIGGER reject_copy BEFORE INSERT ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.reject_copy()');
 await assert.rejects(org.migrateLegacy(),/test_copy_failure/);
 assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.organizations')).rows[0].n,'0');
 assert.equal((await pool.query("SELECT count(*) n FROM pg_trigger WHERE tgname='crm_org_experiment_legacy_fence' AND NOT tgisinternal")).rows[0].n,'0');
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,seed);
 await pool.query('DROP TRIGGER reject_copy ON crm_org_experiment.organizations');
 // Simulate an old instance already holding the compatibility lock: cutover
 // must wait, then copy its final committed write, not an earlier snapshot.
 const c=await pool.connect();await c.query('BEGIN');const locked=await c.query('SELECT payload,md5(payload::text) hash FROM clinic_state WHERE id=1 FOR UPDATE');
 const loaded=await relational.load(c,locked.rows[0].payload,locked.rows[0].hash);loaded.state.futureField.lastLegacyWrite='committed';await relational.save(c,loaded.maps,loaded.state);
 const migrating=org.migrateLegacy();let settled=false;migrating.finally(()=>{settled=true;}).catch(()=>{});
 await new Promise(r=>setTimeout(r,80));assert.equal(settled,false);await c.query('COMMIT');c.release();
 assert.deepEqual(await migrating,{status:'migrated'});const expected={...seed,futureField:{dontDelete:true,lastLegacyWrite:'committed'}};
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 assert.deepEqual(await org.transact('first',s=>structuredClone(s)),expected);
 await assert.rejects(legacy.transact(s=>{s.futureField.shouldNotWrite=true}),/legacy_write_blocked/);
 await assert.rejects(pool.query('TRUNCATE clinic_state'),/legacy_write_blocked/);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 // Repeated migration must not overwrite changes made in the new target.
 await org.transact('first',s=>{s.futureField.newWrite=true;});await org.create(other,'Вторая',{updates:[],conversations:{},sends:{},jobs:[]});
 assert.deepEqual(await org.migrateLegacy(),{status:'already_migrated'});
 assert.equal(await org.transact('first',s=>s.futureField.newWrite),true);
 assert.deepEqual((await pool.query('SELECT payload FROM clinic_state WHERE id=1')).rows[0].payload,expected);
 await pool.query('DROP TRIGGER crm_org_experiment_legacy_fence ON clinic_state');
 await assert.rejects(org.migrateLegacy(),/migration_incomplete/);
});

test('experimental server seam: real CRM APIs and Telegram stay within two scoped stores',{skip:!url},async t=>{
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();
 const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());
 const initial=()=>({updates:[],conversations:{},sends:{},jobs:[]});await backend.create('first','Первая',initial());await backend.create(other,'Вторая',initial());
 const scoped=id=>({ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact(id,fn),close:async()=>{}});
 const {createServer}=require('../src/app');const seen=[];
 const fake=async(url,options)=>{seen.push({url,body:JSON.parse(options.body)});return new Response(JSON.stringify({ok:true,result:{message_id:23}}),{status:200,headers:{'content-type':'application/json'}});};
 const key='bootstrap-token-for-testing-1234567890',hookA='hook-for-first-clinic-123456789',hookB='hook-for-second-clinic-12345678';
 const common={ADMIN_TOKEN:key,AI_AUTO_REPLY:'false',STAFF_PASSWORD_VAULT_KEY:'a'.repeat(64)};
 const appA=createServer({testStore:scoped('first'),env:{...common,TELEGRAM_BOT_TOKEN:'bot-first-token',TELEGRAM_WEBHOOK_SECRET:hookA},fetch:fake});
 const appB=createServer({testStore:scoped(other),env:{...common,TELEGRAM_BOT_TOKEN:'bot-second-token',TELEGRAM_WEBHOOK_SECRET:hookB},fetch:fake});
 await Promise.all([appA.ready,appB.ready]);await Promise.all([new Promise(r=>appA.listen(0,'127.0.0.1',r)),new Promise(r=>appB.listen(0,'127.0.0.1',r))]);
 t.after(()=>Promise.all([new Promise(r=>appA.close(r)),new Promise(r=>appB.close(r))]));
 const a='http://127.0.0.1:'+appA.address().port,b='http://127.0.0.1:'+appB.address().port;
 async function req(base,path,{method='GET',token,data,hook}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(hook?{'x-telegram-bot-api-secret-token':hook}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const setup=async(base,login,name)=>req(base,'/api/auth/bootstrap',{method:'POST',data:{setupToken:key,login,name,password:'test-password'}});
 const aa=await setup(a,'managerA','First manager'),bb=await setup(b,'managerB','Second manager');assert.equal(aa.status,200);assert.equal(bb.status,200);const ta=aa.data.token,tb=bb.data.token;
 assert.equal((await req(a,'/api/auth/me',{token:tb})).status,401);assert.equal((await req(b,'/api/auth/me',{token:ta})).status,401);
 const patientA='p_'+ '1'.repeat(32),patientB='p_'+'2'.repeat(32);
 const patient=name=>({name,phone:'1234567',stageNum:1,history:[]});
 assert.equal((await req(a,'/api/manual/patients/'+patientA,{method:'PUT',token:ta,data:{expectedVersion:null,record:patient('Тест Первая')}})).status,200);
 assert.equal((await req(b,'/api/manual/patients/'+patientB,{method:'PUT',token:tb,data:{expectedVersion:null,record:patient('Тест Вторая')}})).status,200);
 assert.deepEqual((await req(a,'/api/manual',{token:ta})).data.patients.map(x=>x.id),[patientA]);assert.deepEqual((await req(b,'/api/manual',{token:tb})).data.patients.map(x=>x.id),[patientB]);
 assert.equal((await req(b,'/api/manual/patients/'+patientA,{method:'PUT',token:tb,data:{expectedVersion:1,record:patient('Подмена')}})).status,409);
 const task='t_'+'1'.repeat(32);assert.equal((await req(b,'/api/manual/tasks/'+task,{method:'PUT',token:tb,data:{expectedVersion:null,record:{title:'Чужая карточка',patientId:patientA}}})).status,400);
 assert.equal((await req(a,'/api/patients/search?q='+encodeURIComponent('Вторая'),{token:ta})).data.items.length,0);
 assert.equal((await req(a,'/api/manage/staff/'+bb.data.user.id,{method:'DELETE',token:ta,data:{confirmed:true}})).status,404);
 assert.equal((await req(a,'/api/manage/staff',{token:ta})).data.users.length,1);assert.equal((await req(b,'/api/manage/staff',{token:tb})).data.users.length,1);
 const staff=await req(a,'/api/manage/staff',{method:'POST',token:ta,data:{login:'adminA',name:'Admin First',role:'administrator',password:'test-password'}});assert.equal(staff.status,200);
 const admin=await req(a,'/api/auth/login',{method:'POST',data:{login:'adminA',password:'test-password'}});assert.equal(admin.status,200);
 assert.equal((await req(b,'/api/auth/login',{method:'POST',data:{login:'adminA',password:'test-password'}})).status,401);
 assert.equal((await req(b,'/api/manage/staff',{token:admin.data.token})).status,401);
 assert.deepEqual((await req(a,'/api/manage/staff-credentials',{token:ta})).data.users.map(u=>u.id),[staff.data.user.id]);
 assert.deepEqual((await req(b,'/api/manage/staff-credentials',{token:tb})).data.users,[]);
 assert.equal((await req(a,'/api/manage/staff-credentials',{token:admin.data.token})).status,403);
 const update=text=>({update_id:123,message:{message_id:44,chat:{id:42,type:'private'},from:{first_name:'Тест'},text}});
 assert.equal((await req(a,'/api/telegram/webhook',{method:'POST',hook:hookB,data:update('проверка')})).status,403);
 assert.equal((await req(a,'/api/telegram/webhook',{method:'POST',hook:hookA,data:update('сообщение первой')})).status,200);
 assert.equal((await req(b,'/api/telegram/webhook',{method:'POST',hook:hookB,data:update('сообщение второй')})).status,200);
 assert.equal((await req(a,'/api/telegram/conversations/42',{token:ta})).data.messages[0].text,'сообщение первой');
 assert.equal((await req(b,'/api/telegram/conversations/42',{token:tb})).data.messages[0].text,'сообщение второй');
 assert.equal((await req(b,'/api/telegram/conversations/42',{token:ta})).status,401);
 const send=(base,token,text,requestId)=>req(base,'/api/telegram/conversations/42/send',{method:'POST',token,data:{text,requestId}});
 assert.equal((await send(a,ta,'ответ первая','request_first_123456')).status,200);assert.equal((await send(b,tb,'ответ вторая','request_second_12345')).status,200);
 assert.equal(seen.length,2);assert.match(seen[0].url,/bot-first-token\/sendMessage$/);assert.equal(seen[0].body.text,'ответ первая');assert.match(seen[1].url,/bot-second-token\/sendMessage$/);assert.equal(seen[1].body.text,'ответ вторая');
 const auditA=await req(a,'/api/manage/audit',{token:ta}),auditB=await req(b,'/api/manage/audit',{token:tb});assert(auditA.data.items.every(e=>e.actorId!==bb.data.user.id));assert(auditB.data.items.every(e=>e.actorId!==aa.data.user.id));
 assert.equal((await req(a,'/api/auth/logout',{method:'POST',token:ta,data:{}})).status,200);assert.equal((await req(a,'/api/auth/me',{token:ta})).status,401);assert.equal((await req(b,'/api/auth/me',{token:tb})).status,200);
});

test('experimental PostgreSQL session routing uses server-side index and rechecks revocation under lock',{skip:!url},async t=>{
 const identity=require('../src/workflow/identity');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url,max:5});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(async()=>{await store.close();await pool.end();});
 const secret=await identity.passwordHash('password-test'),state=()=>({updates:[],conversations:{},sends:{},jobs:[]});const a=state(),b=state();
 const one=identity.bootstrap(a,{login:'firstuser',name:'First'},secret),two=identity.bootstrap(b,{login:'seconduser',name:'Second'},secret);
 a.marker='first-private';b.marker='second-private';await store.create('first','First',a);await store.create(other,'Second',b);
 assert.equal(await store.transactByToken(one.token,(s,u)=>s.marker+':'+u.login),'first-private:firstuser');
 assert.equal(await store.transactByToken(two.token,(s,u)=>s.marker+':'+u.login),'second-private:seconduser');
 await assert.rejects(store.transactByToken('not-a-session',()=>{}),/unauthorized/);
 // A login registered in another clinic must not be claimable, irrespective of case.
 await assert.rejects(store.transact(other,s=>{identity.create(s,{login:'FIRSTUSER',name:'Duplicate',role:'administrator',secret},s.staffUsers[two.user.id]);}),/duplicate key/);
 assert.equal((await store.transact(other,s=>Object.keys(s.staffUsers))).length,1);
 // Hash collisions across clinics abort the whole mutation, rather than routing ambiguously.
 const hash=identity.hash(one.token);
 await assert.rejects(store.transact(other,s=>{s.staffSessions[hash]={userId:two.user.id,expiresAt:Date.now()+60000};}),/duplicate key/);
 assert.equal(await store.transactByToken(one.token,s=>s.marker),'first-private');
 // Hold the clinic row while a request resolves the index, then revoke before
 // releasing it. The waiting request must recheck and never call its callback.
 const c=await pool.connect();await c.query('BEGIN');const locked=await c.query("SELECT payload FROM crm_org_experiment.organizations WHERE id='first' FOR UPDATE");
 let called=false;const pending=store.transactByToken(one.token,()=>{called=true;return 'unsafe';});pending.catch(()=>{});
 await new Promise(r=>setTimeout(r,80));const changed=locked.rows[0].payload;identity.revoke(changed,one.user.id);
 await c.query("UPDATE crm_org_experiment.organizations SET payload=$1::jsonb WHERE id='first'",[JSON.stringify(changed)]);await c.query('DELETE FROM crm_org_experiment.sessions WHERE token_hash=$1',[hash]);await c.query('COMMIT');c.release();
 await assert.rejects(pending,/unauthorized/);assert.equal(called,false);await assert.rejects(store.transactByToken(one.token,()=>{}),/unauthorized/);
 assert.equal(await store.transactByToken(two.token,s=>s.marker),'second-private');
});

test('single experimental server selects clinic from session, never from request headers',{skip:!url},async t=>{
 const identity=require('../src/workflow/identity'),{createServer}=require('../src/app');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());
 const state=()=>({updates:[],conversations:{},sends:{},jobs:[]}),a=state(),b=state(),secret=await identity.passwordHash('test-password');
 const aa=identity.bootstrap(a,{login:'managerA',name:'First'},secret),bb=identity.bootstrap(b,{login:'managerB',name:'Second'},secret);
 await backend.create('first','Первая',a);await backend.create(other,'Вторая',b);
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};
 const app=createServer({testStore:scoped,testOrganizations:backend,env:{AI_AUTO_REPLY:'false',STAFF_PASSWORD_VAULT_KEY:'a'.repeat(64)}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data,headers={}}={}){const r=await fetch(base+path,{method,headers:{...headers,...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const login=async(login,password='test-password')=>req('/api/auth/login',{method:'POST',data:{login,password}});
 const la=await login('managerA'),lb=await login('managerB');assert.equal(la.status,200);assert.equal(lb.status,200);const ta=la.data.token,tb=lb.data.token;assert.equal(la.data.user.id,aa.user.id);assert.equal(lb.data.user.id,bb.user.id);
 assert.equal((await login('managerA','bad-password')).status,401);assert.equal((await login('nobody','bad-password')).status,401);
 const pA='p_'+'1'.repeat(32),pB='p_'+'2'.repeat(32),patient=name=>({name,phone:'1234567',stageNum:1,history:[]});
 assert.equal((await req('/api/manual/patients/'+pA,{method:'PUT',token:ta,data:{expectedVersion:null,record:patient('Первая')}})).status,200);
 assert.equal((await req('/api/manual/patients/'+pB,{method:'PUT',token:tb,data:{expectedVersion:null,record:patient('Вторая')}})).status,200);
 const pretendOther={'x-organization-id':other,'x-clinic-id':other};
 const viewA=await req('/api/manual?organization='+other,{token:ta,headers:pretendOther});assert.deepEqual(viewA.data.patients.map(p=>p.id),[pA]);
 assert.deepEqual((await req('/api/manual?organization=first',{token:tb,headers:{'x-organization-id':'first'}})).data.patients.map(p=>p.id),[pB]);
 assert.equal((await req('/api/manual/patients/'+pB,{method:'PUT',token:ta,headers:pretendOther,data:{expectedVersion:1,record:patient('Подмена')}})).status,409);
 assert.equal((await req('/api/manage/staff/'+bb.user.id,{method:'DELETE',token:ta,data:{confirmed:true}})).status,404);
 assert.equal((await req('/api/patients/search?q='+encodeURIComponent('Вторая'),{token:ta})).data.items.length,0);
 assert.equal((await req('/api/telegram/webhook',{method:'POST',data:{update_id:5}})).status,503);assert.equal((await req('/api/assistant/command',{method:'POST',token:ta,data:{text:'Найди пациента по имени Вторая'}})).data.items.length,0);
 assert.equal((await req('/api/auth/bootstrap',{method:'POST',data:{login:'intruder',name:'x',password:'test-password',setupToken:'anything'}})).status,403);
 assert.equal((await req('/api/auth/logout',{method:'POST',token:ta,data:{}})).status,200);assert.equal((await req('/api/auth/me',{token:ta})).status,401);assert.equal((await req('/api/auth/me',{token:tb})).data.id,bb.user.id);
});

test('single experimental server registers clinics atomically and rejects concurrent duplicate logins',{skip:!url},async t=>{
 const identity=require('../src/workflow/identity'),{createServer}=require('../src/app');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const backend=openExperimentalStore(url);await backend.ready;t.after(async()=>{await backend.close();await pool.end();});
 const state={updates:[],conversations:{},sends:{},jobs:[],manualPatients:{'p_11111111111111111111111111111111':{id:'p_11111111111111111111111111111111',name:'Только первая',phone:'1234567',version:1}}};
 identity.bootstrap(state,{login:'oldboss',name:'Old manager'},await identity.passwordHash('test-password'));await backend.create('first','Первая',state);
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};
 const app=createServer({testStore:scoped,testOrganizations:backend,env:{AI_AUTO_REPLY:'false'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const register=(login,organizationName='Новая клиника')=>req('/api/auth/register',{method:'POST',data:{organizationName,login,name:'Новый управляющий',password:'test-password'}});
 assert.equal((await register('oldboss')).status,409);assert.equal((await register('short',' ')).status,400);
 const [r1,r2]=await Promise.all([register('sameuser','Одна'),register('SAMEUSER','Другая')]);assert.deepEqual([r1.status,r2.status].sort(),[200,409]);
 const win=r1.status===200?r1:r2;assert.equal(win.data.user.role,'manager');assert.ok(win.data.token);assert.equal(r1.status===409?r1.data.token:r2.data.token,undefined);
 assert.equal((await req('/api/manual',{token:win.data.token})).data.patients.length,0);
 assert.equal((await req('/api/manage/staff',{token:win.data.token})).data.users.length,1);
 assert.equal((await req('/api/auth/login',{method:'POST',data:{login:'sameuser',password:'test-password'}})).status,200);
 assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.organizations')).rows[0].n,'2');
 assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.logins')).rows[0].n,'2');
 // An insertion failure cannot leave a clinic, login, session, or usable token.
 await pool.query("CREATE FUNCTION crm_org_experiment.reject_new() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced_registration_failure'; END $$");
 await pool.query('CREATE TRIGGER reject_new BEFORE INSERT ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.reject_new()');
 await assert.rejects(backend.register({organizationName:'No clinic',login:'nevercreated',name:'Manager',password:'test-password'}),/forced_registration_failure/);
 assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.organizations')).rows[0].n,'2');assert.equal((await pool.query("SELECT count(*) n FROM crm_org_experiment.logins WHERE login='nevercreated'")).rows[0].n,'0');
});

test('single experimental server isolates assistant contexts and proposals across clinics',{skip:!url},async t=>{
 const identity=require('../src/workflow/identity'),{createServer}=require('../src/app');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());
 const seed=(message)=>({updates:[],conversations:{'42':{id:'42',name:'Чат',messages:[{id:'1',direction:'in',text:message}]}},sends:{},jobs:[]});
 const a=seed('FIRST_PRIVATE_CONTEXT'),b=seed('SECOND_PRIVATE_CONTEXT'),secret=await identity.passwordHash('test-password');
 const ua=identity.bootstrap(a,{login:'a_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'b_manager',name:'Второй'},secret);
 b.conversations['99']={id:'99',name:'Только вторая',messages:[{id:'99',direction:'in',text:'SECOND_ONLY'}]};await backend.create('first','Первая',a);await backend.create(other,'Вторая',b);
 const calls=[];let pause=false,release,entered;const fake=async(_url,opt)=>{const body=JSON.parse(opt.body);calls.push(body);if(pause){entered();await new Promise(r=>{release=r;});pause=false;}
  const task=body.systemInstruction.parts[0].text.includes('needsAction'),answer=task?{needsAction:true,title:'Связаться с пациентом'}:{summary:'Тестовое краткое содержание'};
  return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify(answer)}]}}]})};};
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};
 const app=createServer({testStore:scoped,testOrganizations:backend,env:{AI_AUTO_REPLY:'false',GEMINI_API_KEY:'fake'},fetch:fake});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const command=(token,text,chatId='42')=>req('/api/assistant/command',{method:'POST',token,data:{text,chatId}});
 const sA=await command(ua.token,'Кратко перескажи переписку'),sB=await command(ub.token,'Кратко перескажи переписку');assert.equal(sA.status,200);assert.equal(sB.status,200);
 assert.match(JSON.stringify(calls[0]),/FIRST_PRIVATE_CONTEXT/);assert.doesNotMatch(JSON.stringify(calls[0]),/SECOND_PRIVATE_CONTEXT/);assert.match(JSON.stringify(calls[1]),/SECOND_PRIVATE_CONTEXT/);assert.doesNotMatch(JSON.stringify(calls[1]),/FIRST_PRIVATE_CONTEXT/);
 assert.equal((await command(ua.token,'Кратко перескажи переписку','99')).status,404);assert.equal(calls.length,2);
 const proposal=await command(ua.token,'Подготовь задачу по этому диалогу');assert.equal(proposal.status,200);
 const confirm={proposalId:proposal.data.proposalId,title:proposal.data.title,assigneeUserId:ua.user.id,dueAt:null,reviewed:true};
 assert.equal((await req('/api/assistant/proposals/confirm',{method:'POST',token:ub.token,data:{...confirm,assigneeUserId:ub.user.id}})).status,404);
 const result=await Promise.all([req('/api/assistant/proposals/confirm',{method:'POST',token:ua.token,data:confirm}),req('/api/assistant/proposals/confirm',{method:'POST',token:ua.token,data:confirm})]);assert.deepEqual(result.map(x=>x.status).sort(),[200,409]);
 assert.equal((await req('/api/manual',{token:ua.token})).data.tasks.length,1);assert.equal((await req('/api/manual',{token:ub.token})).data.tasks.length,0);
 // A changed chat in the other clinic does not invalidate this request.
 pause=true;let started=new Promise(r=>{entered=r;});let pending=command(ua.token,'Кратко перескажи переписку');await started;
 await backend.transact(other,s=>{s.conversations['42'].messages.push({id:'2',direction:'in',text:'SECOND_NEW'});});release();assert.equal((await pending).status,200);
 // A changed chat in the same clinic invalidates the pending answer.
 pause=true;started=new Promise(r=>{entered=r;});pending=command(ua.token,'Кратко перескажи переписку');await started;
 await backend.transact('first',s=>{s.conversations['42'].messages.push({id:'2',direction:'in',text:'FIRST_NEW'});});release();assert.equal((await pending).status,409);
});

test('local experiment: encrypted bot credentials, unique bot ownership and secret-bound routing',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const backend=openExperimentalStore(url);await backend.ready;t.after(async()=>{await backend.close();await pool.end();});const empty=()=>({updates:[],conversations:{},sends:{},jobs:[]});await backend.create('first','Первая',empty());await backend.create(other,'Вторая',empty());
 const key=crypto.randomBytes(32),verify=async token=>({id:Number(token.split(':')[0]),is_bot:true});
 const bots=openExperimentalBots({databaseUrl:url,key,verify});await bots.ready;t.after(()=>bots.close());
 const tokenA='123456:'+ 'a'.repeat(35),tokenB='654321:'+ 'b'.repeat(35);const first=await bots.connect('first',tokenA),second=await bots.connect(other,tokenB);
 assert.deepEqual(await bots.route(first.route,first.secret),{organizationId:'first',botId:'123456',revision:1});assert.deepEqual(await bots.route(second.route,second.secret),{organizationId:other,botId:'654321',revision:1});
 assert.equal(await bots.route(first.route,second.secret),null);assert.equal(await bots.route(second.route,first.secret),null);assert.equal(await bots.route('not-a-route',first.secret),null);
 const rows=(await pool.query('SELECT * FROM crm_org_experiment.bots')).rows,serialized=JSON.stringify(rows);for(const secret of [tokenA,tokenB,first.secret,second.secret])assert.equal(serialized.includes(secret),false);
 const creds=await bots.credentials('first');assert.equal(creds.token,tokenA);assert.equal(creds.secret,first.secret);
 await assert.rejects(bots.connect(other,tokenA),/bot_already_connected/);assert.equal((await bots.credentials(other)).token,tokenB);
 const wrong=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify});await wrong.ready;t.after(()=>wrong.close());
 await assert.rejects(wrong.credentials('first'),/bot_credentials_unavailable/);await assert.rejects(wrong.route(first.route,first.secret),/bot_credentials_unavailable/);await assert.rejects(wrong.connect('first',tokenA),/bot_credentials_unavailable/);assert.equal((await bots.credentials('first')).token,tokenA);
 const newToken='123456:'+'c'.repeat(35),rotated=await bots.connect('first',newToken);assert.equal(rotated.revision,2);assert.equal(await bots.route(first.route,first.secret),null);assert.equal((await bots.route(rotated.route,rotated.secret)).organizationId,'first');assert.equal((await bots.credentials('first')).token,newToken);
 const invalid=openExperimentalBots({databaseUrl:url,key,verify:async()=>({id:999999,is_bot:true})});await invalid.ready;t.after(()=>invalid.close());await assert.rejects(invalid.connect('first',newToken),/bot_verification_failed/);assert.equal((await bots.credentials('first')).token,newToken);
 const same='777777:'+'z'.repeat(35),race=await Promise.allSettled([bots.connect('first',same),bots.connect(other,same)]);
 assert.equal(race.filter(x=>x.status==='fulfilled').length,1);assert.equal(race.filter(x=>x.status==='rejected'&&x.reason.message==='bot_already_connected').length,1);
 assert.equal((await pool.query("SELECT count(*) n FROM crm_org_experiment.bots WHERE bot_id='777777'")).rows[0].n,'1');
 // Ciphertexts cannot be moved to another organization even if the DB is altered.
 await pool.query("UPDATE crm_org_experiment.bots SET token_box=(SELECT token_box FROM crm_org_experiment.bots WHERE organization_id='first') WHERE organization_id=$1",[other]);await assert.rejects(bots.credentials(other),/bot_credentials_unavailable/);
});

test('single experimental server receives each bot webhook only into its own clinic',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());const state=()=>({updates:[],conversations:{},sends:{},jobs:[]}),a=state(),b=state(),secret=await identity.passwordHash('test-password');
 const ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await backend.create('first','Первая',a);await backend.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async t=>({id:Number(t.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());
 const botA=await bots.connect('first','123456:'+'a'.repeat(35)),botB=await bots.connect(other,'654321:'+'b'.repeat(35));
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};
 const app=createServer({testStore:scoped,testOrganizations:backend,testBots:bots,env:{AI_AUTO_REPLY:'false'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data,hook}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(hook?{'x-telegram-bot-api-secret-token':hook}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const update=(id,text)=>({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},from:{first_name:'Тест'},text}}),webhook=(bot,data,hook=bot.secret)=>req('/api/telegram/webhook/'+bot.route,{method:'POST',hook,data});
 assert.equal((await webhook(botA,update(10,'первая'),botB.secret)).status,403);
 assert.equal((await webhook(botA,update(10,'первая'))).status,200);assert.equal((await webhook(botB,update(10,'вторая'))).status,200);
 assert.equal((await webhook(botA,update(10,'не повторять'))).status,200);
 assert.deepEqual((await req('/api/telegram/conversations/42',{token:ua.token})).data.messages.map(x=>x.text),['первая']);
 assert.deepEqual((await req('/api/telegram/conversations/42',{token:ub.token})).data.messages.map(x=>x.text),['вторая']);
 assert.equal((await req('/api/telegram/conversations/999/send',{method:'POST',token:ua.token,data:{text:'x',requestId:'q'.repeat(20)}})).status,404);
 const found=await bots.route(botA.route,botA.secret),rotated=await bots.connect('first','123456:'+'c'.repeat(35));let called=false;
 await assert.rejects(backend.transactWebhook(found,botA.route,botA.secret,()=>{called=true;}),/invalid_webhook/);assert.equal(called,false);
 assert.equal((await webhook(botA,update(11,'старый бот'))).status,403);assert.equal((await webhook(rotated,update(11,'новый бот'))).status,200);
 assert.deepEqual((await req('/api/telegram/conversations/42',{token:ua.token})).data.messages.map(x=>x.text),['первая','новый бот']);
 assert.deepEqual((await req('/api/telegram/conversations/42',{token:ub.token})).data.messages.map(x=>x.text),['вторая']);
});

test('single experimental server sends through the correct clinic bot and fences reconnects',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());const secret=await identity.passwordHash('test-password'),state=text=>({updates:[],conversations:{'42':{id:'42',name:'Тест',messages:[{id:'1',direction:'in',text}]}},sends:{},jobs:[]});const a=state('первая'),b=state('вторая');
 const ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await backend.create('first','Первая',a);await backend.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async t=>({id:Number(t.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());
 const tokenA='123456:'+'a'.repeat(35),tokenB='654321:'+'b'.repeat(35),newToken='123456:'+'c'.repeat(35);await bots.connect('first',tokenA);await bots.connect(other,tokenB);
 let unblock,notify;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{unblock=r;}),calls=[];
 const fake=async(url,opt)=>{const body=JSON.parse(opt.body);calls.push({url,body});if(body.text==='первый ожидает'){notify();await gate;}if(body.text==='сбой')throw Error('synthetic network failure');return {ok:true,json:async()=>({ok:true,result:{message_id:77}})};};
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};const app=createServer({testStore:scoped,testOrganizations:backend,testBots:bots,env:{AI_AUTO_REPLY:'false'},fetch:fake});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));t.after(()=>unblock());
 const base='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const send=(token,text,key='same_request_123456')=>req('/api/telegram/conversations/42/send',{method:'POST',token,data:{text,requestId:key}});
 const pending=send(ua.token,'первый ожидает');await entered;
 assert.equal((await send(ua.token,'дубликат')).status,409);assert.equal((await send(ub.token,'ответ второй')).status,200);
 await assert.rejects(bots.connect('first',newToken),/bot_send_pending/);
 assert.equal((await req('/api/auth/logout',{method:'POST',token:ua.token,data:{}})).status,200);unblock();assert.equal((await pending).status,200);
 const firstState=await backend.transact('first',s=>structuredClone(s));assert.equal(firstState.sends.same_request_123456.status,'sent');assert.equal(firstState.conversations['42'].messages.at(-1).text,'первый ожидает');
 assert.match(calls.find(c=>c.body.text==='первый ожидает').url,new RegExp('bot'+tokenA+'/sendMessage$'));assert.match(calls.find(c=>c.body.text==='ответ второй').url,new RegExp('bot'+tokenB+'/sendMessage$'));
 const login=await req('/api/auth/login',{method:'POST',data:{login:'first_manager',password:'test-password'}});assert.equal(login.status,200);const ta=login.data.token;
 const stale=await bots.credentials('first');await bots.connect('first',newToken);let staleCalled=false;await assert.rejects(backend.transactByTokenWithBot(ta,stale,()=>{staleCalled=true;}),/bot_changed/);assert.equal(staleCalled,false);
 assert.equal((await send(ta,'после замены','after_rotate_1234567')).status,200);assert.match(calls.find(c=>c.body.text==='после замены').url,new RegExp('bot'+newToken+'/sendMessage$'));
 const fail=await send(ta,'сбой','failure_request_1234');assert.equal(fail.status,502);assert.equal((await send(ta,'сбой','failure_request_1234')).status,409);assert.equal((await backend.transact('first',s=>s.sends.failure_request_1234.status)),'unknown');
 const viewA=await req('/api/telegram/conversations/42',{token:ta}),viewB=await req('/api/telegram/conversations/42',{token:ub.token});assert(viewA.data.messages.some(m=>m.text==='после замены'));assert(!viewA.data.messages.some(m=>m.text==='ответ второй'));assert(viewB.data.messages.some(m=>m.text==='ответ второй'));assert(!viewB.data.messages.some(m=>m.text==='после замены'));assert(!JSON.stringify(viewA.data).includes(newToken));
});

test('offline recovery preserves uncertain sends per clinic until manager review',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const backend=openExperimentalStore(url);await backend.ready;t.after(async()=>{await backend.close();await pool.end();});const secret=await identity.passwordHash('test-password');const state=()=>({updates:[],conversations:{'42':{id:'42',name:'Тест',messages:[{id:'1',direction:'in',text:'synthetic'}]}},sends:{},jobs:[]});const a=state(),b=state();
 const ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret),admin=identity.create(a,{login:'first_admin',name:'Администратор',role:'administrator',secret},a.staffUsers[ua.user.id]),adminToken=identity.issue(a,a.staffUsers[admin.user.id]);
 await backend.create('first','Первая',a);await backend.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async t=>({id:Number(t.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));await bots.connect(other,'654321:'+'b'.repeat(35));
 const keyA='pending_first_123456',keyB='pending_second_12345';
 await backend.transact('first',s=>{s.sends[keyA]={chatId:'42',status:'pending',kind:'experimental_manual',at:'2030-01-01',actorId:ua.user.id};s.sends.keep={status:'sent'};});
 await backend.transact(other,s=>{s.sends[keyB]={chatId:'42',status:'pending',kind:'experimental_manual',at:'2030-01-01',actorId:ub.user.id};s.sends.legacy={status:'pending'};});
 await assert.rejects(backend.recoverAfterTestShutdown(''),/test_shutdown_confirmation_required/);
 // Force failure on the second clinic: first-clinic recovery must roll back too.
 await pool.query(`CREATE FUNCTION crm_org_experiment.fail_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${other}' THEN RAISE EXCEPTION 'recovery_test_failure'; END IF; RETURN NEW; END $$`);
 await pool.query('CREATE TRIGGER fail_recovery BEFORE UPDATE ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_recovery()');
 await assert.rejects(backend.recoverAfterTestShutdown('ALL_TEST_INSTANCES_STOPPED'),/recovery_test_failure/);assert.equal(await backend.transact('first',s=>s.sends[keyA].status),'pending');
 await pool.query('DROP TRIGGER fail_recovery ON crm_org_experiment.organizations');
 assert.deepEqual(await backend.recoverAfterTestShutdown('ALL_TEST_INSTANCES_STOPPED'),{recovered:2});assert.deepEqual(await backend.recoverAfterTestShutdown('ALL_TEST_INSTANCES_STOPPED'),{recovered:0});
 const after=await backend.transact(other,s=>structuredClone(s));assert.equal(after.sends[keyB].status,'unknown');assert.equal(after.sends.legacy.status,'pending');assert.equal(after.conversations['42'].messages.length,1);
 await assert.rejects(bots.connect('first','123456:'+'c'.repeat(35)),/bot_send_pending/);
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};let sends=0;
 const app=createServer({testStore:scoped,testOrganizations:backend,testBots:bots,env:{AI_AUTO_REPLY:'false'},fetch:async()=>{sends++;throw Error('unexpected');}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port;async function req(path,{method='GET',token,data}={}){const r=await fetch(base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const list='/api/telegram/uncertain-sends',review=(token,key,reviewed)=>req(list+'/'+key+'/review',{method:'POST',token,data:{reviewed}});
 assert.deepEqual((await req(list,{token:ua.token})).data.items.map(x=>x.requestId),[keyA]);assert.deepEqual((await req(list,{token:ub.token})).data.items.map(x=>x.requestId),[keyB]);assert.equal((await req(list,{token:adminToken})).status,403);
 assert.equal((await review(ub.token,keyA,true)).status,404);assert.equal((await review(adminToken,keyA,true)).status,403);assert.equal((await review(ua.token,keyA,false)).status,400);
 assert.equal((await review(ua.token,keyA,true)).status,200);assert.equal((await review(ua.token,keyA,true)).status,200);
 assert.equal(await backend.transact('first',s=>s.sends[keyA].status),'unknown');assert.equal((await req(list,{token:ua.token})).data.items.length,0);
 const duplicate=await req('/api/telegram/conversations/42/send',{method:'POST',token:ua.token,data:{text:'не повторять',requestId:keyA}});assert.equal(duplicate.status,409);assert.equal(sends,0);
 await bots.connect('first','123456:'+'c'.repeat(35));await assert.rejects(bots.connect(other,'654321:'+'d'.repeat(35)),/bot_send_pending/);
 const audit=(await req('/api/manage/audit',{token:ua.token})).data.items;assert(audit.some(x=>x.action==='experimental_send_recovery'));assert(audit.some(x=>x.action==='experimental_send_reviewed'));
});

test('registration UI appears only on experimental server and creates an isolated clinic',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const {JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const backend=openExperimentalStore(url);await backend.ready;t.after(()=>backend.close());const source={updates:[],conversations:{},sends:{},jobs:[],manualPatients:{'p_11111111111111111111111111111111':{id:'p_11111111111111111111111111111111',name:'Только первая',phone:'1234567',version:1}}};identity.bootstrap(source,{login:'oldmanager',name:'Old'},await identity.passwordHash('test-password'));await backend.create('first','Первая',source);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());
 const scoped={ready:backend.ready,kind:'experimental-postgres',transact:fn=>backend.transact('first',fn),close:async()=>{}};const app=createServer({testStore:scoped,testOrganizations:backend,testBots:bots,env:{AI_AUTO_REPLY:'false'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const root='http://127.0.0.1:'+app.address().port;class Local extends ResourceLoader{fetch(u,o){return u.startsWith(root+'/')?super.fetch(u,o):null;}}const vc=new VirtualConsole(),errors=[];vc.on('jsdomError',e=>errors.push(e.message));
 const dom=await JSDOM.fromURL(root+'/',{resources:new Local(),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:vc,beforeParse(w){w.fetch=(u,o)=>fetch(new URL(u,root),o);}});t.after(()=>dom.window.close());const w=dom.window,d=w.document;await new Promise(r=>w.addEventListener('load',r));
 for(let i=0;i<100&&d.getElementById('crm-register-toggle').hidden;i++)await new Promise(r=>setTimeout(r,10));assert.equal(d.getElementById('crm-register-toggle').hidden,false);
 d.getElementById('crm-register-toggle').click();assert.equal(d.getElementById('tg-login-title').textContent,'Регистрация клиники');assert.notEqual(d.getElementById('registration-clinic-wrap').style.display,'none');
 d.getElementById('crm-register-clinic').value='Вторая клиника';d.getElementById('crm-login-name').value='Новый управляющий';d.getElementById('crm-login-username').value='newmanager';d.getElementById('crm-login-password').value='new-test-password';await w.tgLogin();
 assert.equal(w.crmUser?.role,'manager');assert.equal(w.crmUser?.login,'newmanager');assert.equal(d.getElementById('tg-login-modal').classList.contains('open'),false);assert.equal(d.getElementById('crm-login-password').value,'');assert(!JSON.stringify(w.sessionStorage).includes('new-test-password'));
 assert.equal((await w.crmApi('/api/manual')).patients.length,0);assert.equal((await w.crmApi('/api/manage/staff')).users.length,1);
 w.tgLogout();await new Promise(r=>setTimeout(r,30));d.getElementById('crm-register-toggle').click();d.getElementById('crm-register-clinic').value='Повтор';d.getElementById('crm-login-name').value='Управляющий';d.getElementById('crm-login-username').value='newmanager';d.getElementById('crm-login-password').value='new-test-password';await w.tgLogin();assert.match(d.getElementById('crm-login-error').textContent,/логин уже занят/i);assert.equal(d.getElementById('crm-login-password').value,'');assert.equal(d.getElementById('tg-login-title').textContent,'Регистрация клиники');
 await new Promise(r=>setTimeout(r,100));assert.deepEqual(errors,[]);
});

test('experimental AI job reservations isolate clinics and reject stale ownership and bot revisions',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiClaim}=require('../src/workflow/experimental-tenant-ai-claim');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());
 const state=(text,name)=>({updates:[],conversations:{'42':{id:'42',mode:'ai',modeVersion:1,messages:[{id:'1',direction:'in',text}]}},sends:{},jobs:[{id:'job_10',updateId:10,chatId:'42',settingsVersion:1,stage:'queued'}],aiSettingsVersions:[{version:1,config:{style:'friendly',wording:'standard',facts:{name,address:'',phone:'',hours:''},factsConfirmed:true,defaultAssignee:'',rules:[]}}]});
 await store.create('first','Первая',state('только первая','Клиника А'));await store.create(other,'Вторая',state('только вторая','Клиника Б'));
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));await bots.connect(other,'654321:'+'b'.repeat(35));
 const a=await bots.credentials('first'),b=await bots.credentials(other),queue=openExperimentalTenantAiClaim(store);
 // Two workers race for the same job: exactly one can acquire it.
 const claims=await Promise.all([queue.claim('first',a),queue.claim('first',a)]);assert.equal(claims.filter(Boolean).length,1);const ta=claims.find(Boolean),tb=await queue.claim(other,b);
 assert.equal(ta.history,'Собеседник: только первая');assert.equal(tb.history,'Собеседник: только вторая');assert.equal(ta.clinic.facts.name,'Клиника А');assert.equal(tb.clinic.facts.name,'Клиника Б');
 assert.equal(await queue.isCurrent(ta),true);assert.equal(await queue.isCurrent(tb),true);assert.equal(await queue.isCurrent({...ta,organizationId:other,botRevision:b.revision,botRoute:b.route}),false);
 assert.equal(await queue.isCurrent({...ta,owner:'not-owner'}),false);
 await store.transact(other,s=>{s.jobs[0].leaseUntil=1;});assert.equal(await queue.isCurrent(tb),false);assert.equal(await queue.reserve(tb,'ответ'),null);assert.equal(await queue.claim(other,b),null);
 await store.transact(other,s=>{s.jobs[0].leaseUntil=Date.now()+60000;s.conversations['42'].mode='assigned';s.conversations['42'].modeVersion++;});assert.equal(await queue.isCurrent(tb),false);assert.equal(await queue.reserve(tb,'ответ'),null);
 await store.transact('first',s=>{s.aiSettingsVersions.push({...s.aiSettingsVersions[0],version:2});});assert.equal(await queue.isCurrent(ta),false);assert.equal(await queue.reserve(ta,'ответ'),null);
 // Reconnection during generation is permitted, but the old reservation is invalid.
 await bots.connect('first','123456:'+'c'.repeat(35));await assert.rejects(queue.claim('first',a),/bot_changed/);assert.equal(await queue.isCurrent(ta),false);assert.equal(await queue.reserve(ta,'ответ'),null);
 // Expired reservations are not silently stolen or executed a second time.
 await store.transact('first',s=>{s.jobs[0].leaseUntil=1;});assert.equal(await queue.claim('first',await bots.credentials('first')),null);
 assert.deepEqual(await store.transact(other,s=>s.conversations['42'].messages.map(m=>m.text)),['только вторая']);
});

test('experimental AI send reservation is atomic, clinic scoped and fenced against changes',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiClaim}=require('../src/workflow/experimental-tenant-ai-claim');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());
 const state=text=>({updates:[],conversations:{'42':{id:'42',mode:'ai',modeVersion:1,messages:[{id:'1',direction:'in',text}]}},sends:{},jobs:[{id:'job_10',updateId:10,chatId:'42',settingsVersion:0,stage:'queued'}]});
 await store.create('first','Первая',state('первое сообщение'));await store.create(other,'Вторая',state('второе сообщение'));
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));await bots.connect(other,'654321:'+'b'.repeat(35));
 const a=await bots.credentials('first'),b=await bots.credentials(other),queue=openExperimentalTenantAiClaim(store),ta=await queue.claim('first',a),tb=await queue.claim(other,b);
 assert.equal(await queue.reserve({...ta,organizationId:other,botRevision:b.revision,botRoute:b.route},'чужой ответ'),null);
 assert.equal(await queue.reserve(ta,'Стоимость составит 1000 рублей'),null);
 await store.transact(other,s=>{s.conversations['42'].messages.push({id:'2',direction:'in',text:'новое сообщение'});});assert.equal(await queue.isCurrent(tb),false);assert.equal(await queue.reserve(tb,'старый ответ'),null);
 await store.transact(other,s=>{s.conversations['42'].messages.pop();s.jobs.push({id:'job_11',chatId:'42',stage:'queued'});});assert.equal(await queue.reserve(tb,'старый ответ'),null);
 await store.transact(other,s=>{s.jobs.pop();});
 // A database failure rolls back both the stage and the pending record.
 await pool.query("CREATE FUNCTION crm_org_experiment.fail_reserve() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='first' THEN RAISE EXCEPTION 'forced_reserve_failure'; END IF; RETURN NEW; END $$");
 await pool.query('CREATE TRIGGER fail_reserve BEFORE UPDATE ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_reserve()');
 await assert.rejects(queue.reserve(ta,'Здравствуйте'),/forced_reserve_failure/);await pool.query('DROP TRIGGER fail_reserve ON crm_org_experiment.organizations');
 assert.deepEqual(await store.transact('first',s=>({stage:s.jobs[0].stage,sends:s.sends})),{stage:'generating',sends:{}});
 const race=await Promise.all([queue.reserve(ta,'Ответ первой'),queue.reserve(ta,'Ответ первой')]);assert.equal(race.filter(Boolean).length,1);
 const rb=await queue.reserve(tb,'Ответ второй');assert.equal(rb.key,'auto_00000000000000000010');assert.equal(race.find(Boolean).key,'auto_00000000000000000010');
 const sa=await store.transact('first',s=>structuredClone(s)),sb=await store.transact(other,s=>structuredClone(s));
 assert.equal(sa.sends[rb.key].status,'pending');assert.equal(sb.sends[rb.key].status,'pending');assert.equal(sa.sends[rb.key].botRoute,a.route);assert.equal(sb.sends[rb.key].botRoute,b.route);assert.equal(sa.jobs[0].stage,'sending');assert.equal(sb.jobs[0].stage,'sending');
 await assert.rejects(bots.connect('first','123456:'+'c'.repeat(35)),/bot_send_pending/);await assert.rejects(bots.connect(other,'654321:'+'d'.repeat(35)),/bot_send_pending/);
 assert.equal(await queue.reserve(ta,'повтор'),null);assert.equal(sa.conversations['42'].messages.length,1);assert.equal(sb.conversations['42'].messages.length,1);
});

test('experimental AI send outcome and offline recovery preserve uncertain results per clinic',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiClaim}=require('../src/workflow/experimental-tenant-ai-claim');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());
 const state=text=>({updates:[],conversations:{'42':{id:'42',mode:'ai',modeVersion:1,messages:[{id:'1',direction:'in',text}]}},sends:{},jobs:[{id:'job_10',updateId:10,chatId:'42',settingsVersion:0,stage:'queued'}]});
 const a=state('первая'),b=state('вторая'),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);
 await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));await bots.connect(other,'654321:'+'b'.repeat(35));
 const queue=openExperimentalTenantAiClaim(store),ca=await bots.credentials('first'),cb=await bots.credentials(other),ra=await queue.reserve(await queue.claim('first',ca),'Ответ первой'),rb=await queue.reserve(await queue.claim(other,cb),'Ответ второй');
 assert.equal(await queue.finish({...ra,text:'изменённый'}, {status:'sent',messageId:100}),false);
 assert.equal(await queue.finish({...ra,organizationId:other},{status:'sent',messageId:100}),false);
 await assert.rejects(queue.finish(ra,{status:'sent',messageId:0}),/invalid_send_result/);
 const completed=await Promise.all([queue.finish(ra,{status:'sent',messageId:100}),queue.finish(ra,{status:'sent',messageId:100})]);assert.deepEqual(completed.sort(),[false,true]);
 assert.deepEqual(await store.transact('first',s=>s.conversations['42'].messages.map(m=>m.text)),['первая','Ответ первой']);assert.deepEqual(await store.transact(other,s=>s.conversations['42'].messages.map(m=>m.text)),['вторая']);
 // Simulate crash before the second completion. This operation is safe only
 // after all actual senders are stopped; no HTTP server is running here.
 await assert.rejects(store.recoverAfterTestShutdown(''),/test_shutdown_confirmation_required/);
 assert.deepEqual(await store.recoverAfterTestShutdown('ALL_TEST_INSTANCES_STOPPED'),{recovered:1});assert.deepEqual(await store.recoverAfterTestShutdown('ALL_TEST_INSTANCES_STOPPED'),{recovered:0});
 assert.equal(await queue.finish(rb,{status:'sent',messageId:101}),false);const after=await store.transact(other,s=>structuredClone(s));
 assert.equal(after.sends[rb.key].status,'unknown');assert.equal(after.jobs[0].stage,'done');assert.equal(after.conversations['42'].waitingPaused,true);assert.equal(after.conversations['42'].messages.length,1);
 await assert.rejects(bots.connect(other,'654321:'+'c'.repeat(35)),/bot_send_pending/);
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}};const app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,env:{AI_AUTO_REPLY:'false'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const base='http://127.0.0.1:'+app.address().port,path='/api/telegram/uncertain-sends';async function req(token,suffix='',method='GET'){const r=await fetch(base+path+suffix,{method,headers:{authorization:'Bearer '+token,...(method==='POST'?{'content-type':'application/json'}:{})},...(method==='POST'?{body:JSON.stringify({reviewed:true})}:{})});return {status:r.status,data:await r.json()};}
 assert.deepEqual((await req(ua.token)).data.items,[]);assert.equal((await req(ub.token)).data.items[0].requestId,rb.key);assert.equal((await req(ua.token,'/'+rb.key+'/review','POST')).status,404);assert.equal((await req(ub.token,'/'+rb.key+'/review','POST')).status,200);
 assert.equal((await store.transact(other,s=>s.sends[rb.key].status)),'unknown');await bots.connect(other,'654321:'+'c'.repeat(35));
 // A definite failure also stops automatic replies; it is not recorded as sent.
 await store.transact('first',s=>{s.jobs.push({id:'job_11',updateId:11,chatId:'42',settingsVersion:0,stage:'queued'});});const rf=await queue.reserve(await queue.claim('first',ca),'Не доставлено');assert.equal(await queue.finish(rf,{status:'failed'}),true);
 const failed=await store.transact('first',s=>structuredClone(s));assert.equal(failed.sends[rf.key].status,'failed');assert.equal(failed.conversations['42'].waitingPaused,true);assert.equal(failed.conversations['42'].messages.some(m=>m.text==='Не доставлено'),false);
 await store.transact('first',s=>{s.conversations['42'].mode='ai';delete s.conversations['42'].waitingPaused;s.jobs.push({id:'job_12',updateId:12,chatId:'42',settingsVersion:0,stage:'queued'});});const ru=await queue.reserve(await queue.claim('first',ca),'Неизвестно');assert.equal(await queue.finish(ru,{status:'unknown'}),true);assert.equal(await queue.finish(ru,{status:'sent',messageId:102}),false);
 assert.equal((await req(ua.token)).data.items[0].requestId,ru.key);await assert.rejects(bots.connect('first','123456:'+'c'.repeat(35)),/bot_send_pending/);assert.equal((await req(ua.token,'/'+ru.key+'/review','POST')).status,200);await bots.connect('first','123456:'+'c'.repeat(35));
});

test('simulated AI workers keep clinic contexts and bot sends separate across concurrent jobs',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());
 const state=(text,name)=>({updates:[],conversations:{'42':{id:'42',mode:'ai',messages:[{id:'1',direction:'in',text}]}},sends:{},jobs:[{id:'job_10',updateId:10,chatId:'42',settingsVersion:1,stage:'queued'}],aiSettingsVersions:[{version:1,config:{style:'friendly',wording:'standard',facts:{name,address:'',phone:'',hours:''},factsConfirmed:true,defaultAssignee:'',rules:[]}}]});
 await store.create('first','Первая',state('сообщение первой','Клиника А'));await store.create(other,'Вторая',state('сообщение второй','Клиника Б'));
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const a='123456:'+'a'.repeat(35),b='654321:'+'b'.repeat(35);await bots.connect('first',a);await bots.connect(other,b);
 const aiCalls=[],sends=[];let notify,release;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;});const worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async(history,opts)=>{aiCalls.push({history,name:opts.clinic.facts.name});return {action:'reply',reply:opts.clinic.facts.name==='Клиника А'?'Ответ первой':'Ответ второй'};},simulateTelegram:async data=>{sends.push(data);if(data.token===a){notify();await gate;}return {status:'sent',messageId:77};}});
 const pending=Promise.all([worker.runOnce('first'),worker.runOnce(other)]);await entered;assert.deepEqual(await worker.runOnce('first'),{status:'idle'});await assert.rejects(bots.connect('first','123456:'+'c'.repeat(35)),/bot_send_pending/);release();const results=await pending;assert.deepEqual(results,[{status:'sent'},{status:'sent'}]);
 assert.deepEqual(aiCalls.sort((a,b)=>a.name.localeCompare(b.name)),[{history:'Собеседник: сообщение первой',name:'Клиника А'},{history:'Собеседник: сообщение второй',name:'Клиника Б'}]);
 assert.deepEqual(sends.sort((x,y)=>x.token.localeCompare(y.token)),[{token:a,chatId:'42',text:'Ответ первой'},{token:b,chatId:'42',text:'Ответ второй'}]);
 assert.deepEqual(await store.transact('first',s=>s.conversations['42'].messages.map(x=>x.text)),['сообщение первой','Ответ первой']);assert.deepEqual(await store.transact(other,s=>s.conversations['42'].messages.map(x=>x.text)),['сообщение второй','Ответ второй']);
 assert.deepEqual(await worker.runOnce('first'),{status:'idle'});assert.equal(sends.length,2);
});

test('simulated AI worker stops on provider errors, bot changes, staff takeover and uncertain sends',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const state={updates:[],conversations:{'42':{id:'42',mode:'ai',modeVersion:0,messages:[{id:'1',direction:'in',text:'тест'}]}},sends:{},jobs:[]};await store.create('first','Первая',state);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));
 let handler,sendHandler=async()=>({status:'sent',messageId:1}),sent=0;const worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:(...args)=>handler(...args),simulateTelegram:async data=>{sent++;return sendHandler(data);}});
 async function add(n){await store.transact('first',s=>{const c=s.conversations['42'];c.mode='ai';c.modeVersion++;delete c.waitingPaused;s.jobs.filter(j=>j.stage==='queued').forEach(j=>j.stage='done');s.jobs.push({id:'job_'+n,updateId:n,chatId:'42',settingsVersion:0,stage:'queued'});});}
 await add(1);handler=async()=>{throw Error('fake AI error');};assert.deepEqual(await worker.runOnce('first'),{status:'handoff'});assert.equal(sent,0);assert.equal(await store.transact('first',s=>s.conversations['42'].mode),'waiting');assert.equal(await store.transact('first',s=>s.jobs.filter(j=>j.kind==='notice'&&j.stage==='queued').length),1);
 await add(2);handler=async()=>({action:'reply',reply:'Стоимость составит 1000 рублей'});assert.deepEqual(await worker.runOnce('first'),{status:'handoff'});assert.equal(sent,0);
 await add(3);handler=async()=>{await bots.connect('first','123456:'+'b'.repeat(35));return {action:'reply',reply:'Здравствуйте'};};assert.deepEqual(await worker.runOnce('first'),{status:'stale'});assert.equal(sent,0);
 await add(4);handler=async()=>{await store.transact('first',s=>{s.conversations['42'].mode='assigned';s.conversations['42'].modeVersion++;});return {action:'reply',reply:'Здравствуйте'};};assert.deepEqual(await worker.runOnce('first'),{status:'stale'});assert.equal(sent,0);assert.equal(await store.transact('first',s=>s.conversations['42'].mode),'assigned');
 await add(6);handler=async()=>{await bots.connect('first','123456:'+'c'.repeat(35));return {action:'handoff',reply:''};};assert.deepEqual(await worker.runOnce('first'),{status:'stale'});assert.equal(await store.transact('first',s=>s.jobs.filter(j=>j.stage==='queued'&&j.kind==='notice').length),0);assert.equal(sent,0);
 await add(5);handler=async()=>({action:'reply',reply:'Здравствуйте'});sendHandler=async()=>{throw Error('fake network uncertainty');};assert.deepEqual(await worker.runOnce('first'),{status:'unknown'});assert.equal(sent,1);
 const after=await store.transact('first',s=>structuredClone(s));assert.equal(after.conversations['42'].waitingPaused,true);assert.equal(after.conversations['42'].messages.length,1);assert.equal(Object.values(after.sends).at(-1).status,'unknown');await assert.rejects(bots.connect('first','123456:'+'c'.repeat(35)),/bot_send_pending/);
 assert.deepEqual(await worker.runOnce('first'),{status:'idle'});assert.equal(sent,1);
});

test('test-only webhook creates per-clinic AI jobs consumed by a simulated worker',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const state=()=>({updates:[],conversations:{},sends:{},jobs:[]}),a=state(),b=state(),secret=await identity.passwordHash('test-password');
 const ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const tokenA='123456:'+'a'.repeat(35),tokenB='654321:'+'b'.repeat(35),botA=await bots.connect('first',tokenA),botB=await bots.connect(other,tokenB);
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}};
 const noToggle=createServer({testStore:scoped,testOrganizations:store,testBots:bots,env:{AI_AUTO_REPLY:'false'}});assert.ok(noToggle,'the environment flag is ignored; the experimental mode still needs an explicit simulator to use its bot');noToggle.emit('close');
 assert.throws(()=>createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true',TELEGRAM_BOT_TOKEN:'not-a-real-token'}}),/invalid_test_ai_simulation/);
 const app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const root='http://127.0.0.1:'+app.address().port,update=(id,text)=>({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},from:{first_name:'Тест'},text}});
 async function hook(bot,id,text,secret=bot.secret){const r=await fetch(root+'/api/telegram/webhook/'+bot.route,{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':secret},body:JSON.stringify(update(id,text))});return r.status;}
 async function chat(token){const r=await fetch(root+'/api/telegram/conversations/42',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200);return r.json();}
 assert.equal(await hook(botA,10,'вопрос первой',botB.secret),403);assert.equal(await hook(botA,10,'вопрос первой'),200);assert.equal(await hook(botB,10,'вопрос второй'),200);
 const ai=[],sends=[],worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async history=>{ai.push(history);return {action:'reply',reply:history.includes('первой')?'Ответ первой':'Ответ второй'};},simulateTelegram:async data=>{sends.push(data);return {status:'sent',messageId:100};}});
 assert.deepEqual(await Promise.all([worker.runOnce('first'),worker.runOnce(other)]),[{status:'sent'},{status:'sent'}]);assert.deepEqual(ai.sort(),['Собеседник: вопрос второй','Собеседник: вопрос первой'].sort());
 assert.deepEqual(sends.sort((x,y)=>x.token.localeCompare(y.token)),[{token:tokenA,chatId:'42',text:'Ответ первой'},{token:tokenB,chatId:'42',text:'Ответ второй'}]);
 assert.deepEqual((await chat(ua.token)).messages.map(x=>x.text),['вопрос первой','Ответ первой']);assert.deepEqual((await chat(ub.token)).messages.map(x=>x.text),['вопрос второй','Ответ второй']);
 assert.equal(await hook(botA,10,'повтор'),200);assert.deepEqual(await worker.runOnce('first'),{status:'idle'});assert.equal(sends.length,2);
 // Intake is queued by the actual webhook and uses the deterministic question.
 assert.equal(await hook(botA,11,'Хочу записаться'),200);assert.deepEqual(await worker.runOnce('first'),{status:'sent'});assert.match((await chat(ua.token)).messages.at(-1).text,/приём|услуг/i);assert.equal(ai.length,2);
 // Explicit patient-provided name is scoped to this clinic, even with same chat id.
 assert.equal(await hook(botB,11,'Меня зовут Анна'),200);await worker.runOnce(other);assert.equal((await chat(ub.token)).patient.name,'Анна');assert.notEqual((await chat(ua.token)).patient?.name,'Анна');
 // Mandatory handoff must never be fed to the model as an ordinary AI job.
 const previousCalls=ai.length;assert.equal(await hook(botA,12,'Болит зуб'),200);assert.equal((await chat(ua.token)).mode,'waiting');assert.deepEqual(await worker.runOnce('first'),{status:'sent'});const handoff=await chat(ua.token);assert.match(handoff.messages.at(-1).text,/передан сотруднику/i);assert.equal(handoff.messages.at(-1).author,'system');assert.deepEqual(await worker.runOnce('first'),{status:'idle'});assert.equal(ai.length,previousCalls);
 // Employee takeover after receiving a webhook cancels the still-queued reply.
 assert.equal(await hook(botB,12,'Ещё вопрос'),200);const take=await fetch(root+'/api/telegram/conversations/42/take',{method:'POST',headers:{authorization:'Bearer '+ub.token,'content-type':'application/json'},body:'{}'});assert.equal(take.status,200);assert.deepEqual(await worker.runOnce(other),{status:'idle'});assert.equal((await chat(ub.token)).mode,'assigned');
});

test('local AI scheduler fairly progresses other clinics while one simulated send is blocked',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation'),{openExperimentalTenantAiScheduler}=require('../src/workflow/experimental-tenant-ai-scheduler');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const third='org_ffffffffffffffffffffffffffffffff',fourth='org_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
 const state=text=>({updates:[],conversations:{'42':{id:'42',mode:'ai',messages:[{direction:'in',text}]}},sends:{},jobs:[{id:'job_10',updateId:10,chatId:'42',settingsVersion:0,stage:'queued'}]});
 await store.create('first','Первая',state('первая'));await store.create(other,'Вторая',state('вторая'));await store.create(third,'Третья',state('третья'));await store.create(fourth,'Без бота',state('четвёртая'));
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const ta='123456:'+'a'.repeat(35),tb='654321:'+'b'.repeat(35),tc='234567:'+'c'.repeat(35);await bots.connect('first',ta);await bots.connect(other,tb);await bots.connect(third,tc);
 assert.deepEqual(await store.pendingOrganizations('',2),['first',other]);assert.deepEqual(await store.pendingOrganizations(other,20),[third]);await assert.rejects(store.pendingOrganizations('',101),/invalid_scan/);
 let notify,release,secondDone,thirdDone;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;}),second=new Promise(r=>{secondDone=r;}),last=new Promise(r=>{thirdDone=r;}),sends=[];
 const simulated=openExperimentalTenantAiSimulation({store,bots,simulateAI:async history=>({action:'reply',reply:'Ответ: '+history}),simulateTelegram:async x=>{sends.push(x);if(x.token===ta){notify();await gate;}return {status:'sent',messageId:77};}});
 const worker={runOnce:async id=>{const result=await simulated.runOnce(id);if(id===other)secondDone();if(id===third)thirdDone();return result;}};
 const scheduler=openExperimentalTenantAiScheduler({store,worker,batchSize:10,concurrency:2});t.after(()=>scheduler.stop());
 await scheduler.tick();await entered;await second;await new Promise(setImmediate);await scheduler.tick();await last;assert.equal(sends.length,3);assert.deepEqual(sends.map(x=>x.token).sort(),[ta,tb,tc].sort());
 let stopped=false;const stopping=scheduler.stop().then(()=>{stopped=true;});await new Promise(setImmediate);assert.equal(stopped,false,'stop waits for in-flight work');release();await stopping;assert.equal(stopped,true);await scheduler.tick();assert.equal(sends.length,3);
 for(const id of ['first',other,third])assert.equal(await store.transact(id,s=>s.conversations['42'].messages.length),2);assert.equal(await store.transact(fourth,s=>s.jobs[0].stage),'queued');
});

test('local AI scheduler cleans obsolete jobs and automatically processes future work',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation'),{openExperimentalTenantAiScheduler}=require('../src/workflow/experimental-tenant-ai-scheduler');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());await store.create('first','Первая',{updates:[],conversations:{'42':{id:'42',mode:'ai',messages:[{direction:'in',text:'тест'}]}},sends:{},jobs:[{id:'missing',updateId:1,chatId:'999',stage:'queued'},{id:'job_2',updateId:2,chatId:'42',settingsVersion:0,stage:'queued'}]});
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));
 let notify;const delivered=new Promise(r=>{notify=r;});let count=0;const simulation=openExperimentalTenantAiSimulation({store,bots,simulateAI:async()=>({action:'reply',reply:'Здравствуйте'}),simulateTelegram:async()=>{count++;notify();return {status:'sent',messageId:1};}});
 const scheduler=openExperimentalTenantAiScheduler({store,worker:simulation,intervalMs:25});t.after(()=>scheduler.stop());scheduler.start();scheduler.start();await delivered;await scheduler.stop();assert.equal(count,1);
 const s=await store.transact('first',x=>structuredClone(x));assert.equal(s.jobs[0].stage,'done');assert.equal(s.jobs[1].stage,'done');assert.equal(s.conversations['42'].messages.length,2);assert.throws(()=>scheduler.start(),/scheduler_stopped/);
});

test('two local AI schedulers cannot send the same job twice',{skip:!url},async t=>{
 const crypto=require('node:crypto'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation'),{openExperimentalTenantAiScheduler}=require('../src/workflow/experimental-tenant-ai-scheduler');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());await store.create('first','Первая',{updates:[],conversations:{'42':{id:'42',mode:'ai',messages:[{direction:'in',text:'тест'}]}},sends:{},jobs:[{id:'job_1',updateId:1,chatId:'42',settingsVersion:0,stage:'queued'}]});
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connect('first','123456:'+'a'.repeat(35));
 let notify,release,count=0;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;});const worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async()=>({action:'reply',reply:'Здравствуйте'}),simulateTelegram:async()=>{count++;notify();await gate;return {status:'sent',messageId:77};}});
 const s1=openExperimentalTenantAiScheduler({store,worker}),s2=openExperimentalTenantAiScheduler({store,worker});t.after(()=>Promise.all([s1.stop(),s2.stop()]));
 await Promise.all([s1.tick(),s2.tick()]);await entered;await Promise.all([s1.tick(),s2.tick()]);assert.equal(count,1);release();await Promise.all([s1.stop(),s2.stop()]);
 const state=await store.transact('first',x=>structuredClone(x));assert.equal(state.conversations['42'].messages.length,2);assert.equal(Object.values(state.sends).length,1);assert.equal(count,1);
});

test('local scheduler handles webhook replies and one handoff notice for each clinic',{skip:!url,timeout:10000},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation'),{openExperimentalTenantAiScheduler}=require('../src/workflow/experimental-tenant-ai-scheduler');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password');const ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const tokenA='123456:'+'a'.repeat(35),tokenB='654321:'+'b'.repeat(35),ba=await bots.connect('first',tokenA),bb=await bots.connect(other,tokenB);
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const root='http://127.0.0.1:'+app.address().port;async function hook(bot,id,text){const r=await fetch(root+'/api/telegram/webhook/'+bot.route,{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':bot.secret},body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},text}})});assert.equal(r.status,200);}
 async function chat(token){const r=await fetch(root+'/api/telegram/conversations/42',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200);return r.json();}
 const calls=[];const simulation=openExperimentalTenantAiSimulation({store,bots,simulateAI:async()=>({action:'reply',reply:'Ваше сообщение получено.'}),simulateTelegram:async data=>{calls.push(data);return {status:'sent',messageId:100+calls.length};}});
 let count=0,waiters=[];const after=n=>count>=n?Promise.resolve():new Promise(resolve=>waiters.push({n,resolve}));const worker={runOnce:async id=>{const result=await simulation.runOnce(id);if(result.status==='sent'){count++;waiters=waiters.filter(w=>{if(count>=w.n){w.resolve();return false;}return true;});}return result;}};
 const scheduler=openExperimentalTenantAiScheduler({store,worker,intervalMs:25,concurrency:2});t.after(()=>scheduler.stop());scheduler.start();
 await Promise.all([hook(ba,10,'Позовите администратора'),hook(bb,10,'Добрый день')]);await after(2);
 const first=await chat(ua.token),second=await chat(ub.token);assert.equal(first.mode,'waiting');assert.equal(first.messages.at(-1).author,'system');assert.match(first.messages.at(-1).text,/передан сотруднику/i);assert.equal(second.messages.at(-1).author,'ai');assert.equal(calls.find(x=>x.token===tokenA).chatId,'42');assert.equal(calls.find(x=>x.token===tokenB).chatId,'42');
 assert.equal(await store.transact('first',s=>s.conversations['42'].awaitingContactReply.name),true);await hook(ba,11,'Анна');await after(3);assert.equal((await chat(ua.token)).patient.name,'Анна');assert.equal((await chat(ua.token)).messages.filter(m=>m.author==='system').length,1);assert.equal((await chat(ub.token)).patient?.name,undefined);
 await hook(ba,11,'повтор');await scheduler.stop();assert.equal(calls.length,3);
});

test('simulated model handoff and provider failure notify once and continue waiting conversation',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const ba=await bots.connect('first','123456:'+'a'.repeat(35)),bb=await bots.connect(other,'654321:'+'b'.repeat(35));
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const root='http://127.0.0.1:'+app.address().port;async function hook(bot,id,text){const r=await fetch(root+'/api/telegram/webhook/'+bot.route,{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':bot.secret},body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},text}})});assert.equal(r.status,200);}
 async function chat(token){const r=await fetch(root+'/api/telegram/conversations/42',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200);return r.json();}
 const calls=[],worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async history=>{if(history.includes('первая'))throw Error('synthetic provider');return {action:'handoff',reply:'',reason:'private raw upstream',summary:''};},simulateTelegram:async data=>{calls.push(data);return {status:'sent',messageId:100+calls.length};}});
 await Promise.all([hook(ba,1,'первый вопрос первая'),hook(bb,1,'второй вопрос')]);assert.deepEqual(await Promise.all([worker.runOnce('first'),worker.runOnce(other)]),[{status:'handoff'},{status:'handoff'}]);
 assert.equal((await chat(ua.token)).mode,'waiting');assert.equal((await chat(ub.token)).mode,'waiting');assert.match((await chat(ua.token)).handoff.reason,/Ошибка ИИ/);assert.doesNotMatch((await chat(ub.token)).handoff.reason,/private raw/);
 assert.deepEqual(await Promise.all([worker.runOnce('first'),worker.runOnce(other)]),[{status:'sent'},{status:'sent'}]);assert.equal((await chat(ua.token)).messages.filter(m=>m.author==='system').length,1);assert.equal((await chat(ub.token)).messages.filter(m=>m.author==='system').length,1);
 await hook(ba,2,'Что дальше?');assert.deepEqual(await worker.runOnce('first'),{status:'sent'});const first=await chat(ua.token);assert.equal(first.mode,'waiting');assert.equal(first.messages.filter(m=>m.author==='system').length,1);assert.match(first.messages.at(-1).text,/время ответа мне неизвестно/);assert.equal(calls.length,3);
 assert.equal((await chat(ub.token)).messages.length,2);
});

test('test bot registration enforces manager sessions, clinic isolation and revocation under lock',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret),admin=identity.create(a,{login:'test_admin',name:'Администратор',role:'administrator',secret},a.staffUsers[ua.user.id]),adminToken=identity.issue(a,a.staffUsers[admin.user.id]);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 let notify,release,verifyCalls=0;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;});const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>{verifyCalls++;if(token.startsWith('222222:')){notify();await gate;}return {id:Number(token.split(':')[0]),is_bot:true};}});await bots.ready;t.after(()=>bots.close());t.after(()=>release());
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,env:{AI_AUTO_REPLY:'false'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));
 const root='http://127.0.0.1:'+app.address().port,path='/api/telegram/test-bot';async function request(token,data){const r=await fetch(root+path,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(data)});return {status:r.status,data:await r.json()};}
 const ta='123456:'+'a'.repeat(35),tb='654321:'+'b'.repeat(35),race='222222:'+'c'.repeat(35);
 assert.equal((await request('',{botToken:ta})).status,401);assert.equal((await request(adminToken,{botToken:ta})).status,403);assert.equal(verifyCalls,0);
 assert.equal((await request(ua.token,{botToken:ta,organizationId:other})).status,400);assert.equal(verifyCalls,0);
 const ra=await request(ua.token,{botToken:ta}),rb=await request(ub.token,{botToken:tb});assert.equal(ra.status,200);assert.deepEqual(ra.data,{connected:true});assert.equal(rb.status,200);assert.deepEqual(rb.data,{connected:true});
 assert.equal((await bots.credentials('first')).token,ta);assert.equal((await bots.credentials(other)).token,tb);assert.equal((await request(ub.token,{botToken:ta})).status,409);assert.equal((await bots.credentials(other)).token,tb);
 await store.transact(other,s=>{s.sends['pending_test']={status:'pending',chatId:'42'};});assert.equal((await request(ub.token,{botToken:'999999:'+'d'.repeat(35)})).status,409);assert.equal((await bots.credentials(other)).token,tb);
 const rows=(await pool.query('SELECT token_box::text t,secret_box::text s FROM crm_org_experiment.bots')).rows;assert(!JSON.stringify(rows).includes(ta));assert(!JSON.stringify(rows).includes(tb));
 const old=await bots.credentials('first'),pending=request(ua.token,{botToken:race});await entered;
 const logout=await fetch(root+'/api/auth/logout',{method:'POST',headers:{authorization:'Bearer '+ua.token}});assert.equal(logout.status,200);release();assert.equal((await pending).status,401);assert.deepEqual(await bots.credentials('first'),old);
 const audit=await store.transact('first',s=>structuredClone(s.audit));assert.equal(audit.filter(x=>x.action==='experimental_bot_connected').length,1);assert(!JSON.stringify(audit).includes(ta));assert(!JSON.stringify(audit).includes(race));
});

test('test bot linking rolls back on audit failure and refuses a concurrent role downgrade',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const state={updates:[],conversations:{},sends:{},jobs:[]},secret=await identity.passwordHash('test-password'),user=identity.bootstrap(state,{login:'test_manager',name:'Управляющий'},secret);await store.create('first','Первая',state);
 let notify,release;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;});const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>{if(token.startsWith('222222:')){notify();await gate;}return {id:Number(token.split(':')[0]),is_bot:true};}});await bots.ready;t.after(()=>bots.close());t.after(()=>release());
 const old='123456:'+'a'.repeat(35),next='654321:'+'b'.repeat(35);await bots.connectForToken(user.token,old);const before=await bots.credentials('first');
 // Preflight updates an unchanged organization; fail only when audit is appended.
 await pool.query("CREATE FUNCTION crm_org_experiment.fail_bot_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF jsonb_array_length(NEW.payload->'audit') > jsonb_array_length(OLD.payload->'audit') THEN RAISE EXCEPTION 'forced_bot_audit_failure'; END IF; RETURN NEW; END $$");await pool.query('CREATE TRIGGER fail_bot_audit BEFORE UPDATE ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_bot_audit()');
 await assert.rejects(bots.connectForToken(user.token,next),/forced_bot_audit_failure/);await pool.query('DROP TRIGGER fail_bot_audit ON crm_org_experiment.organizations');assert.deepEqual(await bots.credentials('first'),before);
 const pending=bots.connectForToken(user.token,'222222:'+'c'.repeat(35));await entered;await store.transact('first',s=>{s.staffUsers[user.user.id].role='administrator';});release();await assert.rejects(pending,/forbidden/);assert.deepEqual(await bots.credentials('first'),before);
});

test('empty local server: two clinics self-register, link simulated bots and run isolated conversations',{skip:!url,timeout:12000},async t=>{
 const crypto=require('node:crypto'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation'),{openExperimentalTenantAiScheduler}=require('../src/workflow/experimental-tenant-ai-scheduler');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());
 // No legacy clinic or placeholder row: the global store must never be used.
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:async()=>{throw Error('unscoped_store_used');},close:async()=>{}};
 const app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));const root='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data,hook}={}){const r=await fetch(root+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(hook?{'x-telegram-bot-api-secret-token':hook}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 assert.equal((await req('/health')).status,200);assert.equal((await req('/api/auth/status')).data.registrationAvailable,true);
 const register=(login,name)=>req('/api/auth/register',{method:'POST',data:{organizationName:name,login,name:'Управляющий '+name,password:'test-password'}});
 const [a,b]=await Promise.all([register('test_clinic_a','Клиника А'),register('test_clinic_b','Клиника Б')]);assert.equal(a.status,200);assert.equal(b.status,200);assert.equal(a.data.user.role,'manager');assert.equal(b.data.user.role,'manager');
 const tokenA=a.data.token,tokenB=b.data.token,botA='123456:'+'a'.repeat(35),botB='654321:'+'b'.repeat(35);
 assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:tokenA,data:{botToken:botA}})).status,200);assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:tokenB,data:{botToken:botB}})).status,200);
 const orgA=await store.organizationForToken(tokenA),orgB=await store.organizationForToken(tokenB);assert.notEqual(orgA,orgB);const ca=await bots.credentials(orgA),cb=await bots.credentials(orgB);
 const p='p_'+('1'.repeat(32)),record={name:'Вымышленная карточка А',phone:'1234567890',stageNum:1,history:[]};assert.equal((await req('/api/manual/patients/'+p,{method:'PUT',token:tokenA,data:{record,expectedVersion:null}})).status,200);assert.equal((await req('/api/manual',{token:tokenB})).data.patients.length,0);assert.equal((await req('/api/manual/patients/'+p,{method:'PUT',token:tokenB,data:{record,expectedVersion:1}})).status,409);
 let count=0,waiters=[];const sent=[],after=n=>count>=n?Promise.resolve():new Promise(resolve=>waiters.push({n,resolve}));const simulation=openExperimentalTenantAiSimulation({store,bots,simulateAI:async history=>({action:'reply',reply:history.includes('вторая')?'Ответ второй':'Ответ первой'}),simulateTelegram:async data=>{sent.push(data);return {status:'sent',messageId:100+sent.length};}});
 const worker={runOnce:async id=>{const result=await simulation.runOnce(id);if(result.status==='sent'){count++;waiters=waiters.filter(w=>{if(count>=w.n){w.resolve();return false;}return true;});}return result;}},scheduler=openExperimentalTenantAiScheduler({store,worker,intervalMs:25,concurrency:2});t.after(()=>scheduler.stop());scheduler.start();
 async function hook(bot,id,text){return req('/api/telegram/webhook/'+bot.route,{method:'POST',hook:bot.secret,data:{update_id:id,message:{message_id:id,chat:{id:42,type:'private'},text}}});}
 await Promise.all([hook(ca,1,'Позовите администратора'),hook(cb,1,'Сообщение вторая')]);await after(2);
 const chatA=()=>req('/api/telegram/conversations/42',{token:tokenA}),chatB=()=>req('/api/telegram/conversations/42',{token:tokenB});
 const first=await chatA(),second=await chatB();assert.equal(first.data.mode,'waiting');assert.equal(first.data.waitingAiActive,true);assert.equal(second.data.mode,'ai');assert.match(first.data.messages.at(-1).text,/передан сотруднику/i);assert.equal(second.data.messages.at(-1).text,'Ответ второй');
 assert.equal(sent.find(x=>x.token===botA).chatId,'42');assert.equal(sent.find(x=>x.token===botB).chatId,'42');
 assert.equal((await req('/api/telegram/conversations/42/take',{method:'POST',token:tokenA,data:{}})).status,200);assert.equal((await chatA()).data.mode,'assigned');assert.equal((await req('/api/telegram/conversations/42/resume',{method:'POST',token:tokenA,data:{}})).status,200);assert.equal((await chatA()).data.mode,'ai');
 await hook(ca,2,'Новый вопрос');await after(3);assert.equal((await chatA()).data.messages.at(-1).text,'Ответ первой');assert.equal((await chatB()).data.messages.length,2);await scheduler.stop();
});

test('local webhook activation reserves per clinic and blocks reconnect while result is unknown',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret),admin=identity.create(a,{login:'admin_one',name:'Администратор',role:'administrator',secret},a.staffUsers[ua.user.id]),adminToken=identity.issue(a,a.staffUsers[admin.user.id]);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const tokenA='123456:'+'a'.repeat(35),tokenB='654321:'+'b'.repeat(35);await bots.connectForToken(ua.token,tokenA);await bots.connectForToken(ub.token,tokenB);
 await assert.rejects(bots.beginWebhookForToken(ua.token,'https://example.test',false),/confirmation_required/);await assert.rejects(bots.beginWebhookForToken(ua.token,'http://example.test',true),/invalid_base_url/);await assert.rejects(bots.beginWebhookForToken(adminToken,'https://example.test',true),/forbidden/);
 const pair=await Promise.allSettled([bots.beginWebhookForToken(ua.token,'https://example.test',true),bots.beginWebhookForToken(ua.token,'https://example.test',true)]);assert.equal(pair.filter(x=>x.status==='fulfilled').length,1);assert.equal(pair.filter(x=>x.status==='rejected'&&x.reason.message==='webhook_result_unresolved').length,1);const pa=pair.find(x=>x.status==='fulfilled').value;
 const pb=await bots.beginWebhookForToken(ub.token,'https://example.test',true);assert.equal(pa.token,tokenA);assert.equal(pb.token,tokenB);assert.notEqual(pa.route,pb.route);assert.equal(pa.target,'https://example.test/api/telegram/webhook/'+pa.route);
 const db=await pool.query('SELECT * FROM crm_org_experiment.webhook_attempts');assert(!JSON.stringify(db.rows).includes(tokenA));assert(!JSON.stringify(db.rows).includes(pa.secret));assert(!JSON.stringify(db.rows).includes(pa.target));
 await assert.rejects(bots.connectForToken(ua.token,'123456:'+'c'.repeat(35)),/webhook_result_unresolved/);assert.equal(await bots.finishWebhook({...pa,organizationId:other},'confirmed'),false);assert.equal(await bots.finishWebhook({...pa,route:pb.route},'confirmed'),false);
 // Completion is recorded even after the initiating manager logs out.
 await store.transact('first',s=>{delete s.staffSessions[identity.hash(ua.token)];});assert.equal(await bots.finishWebhook(pa,'confirmed'),true);assert.equal(await bots.finishWebhook(pa,'confirmed'),false);
 assert.equal(await bots.finishWebhook(pb,'unknown'),true);await assert.rejects(bots.beginWebhookForToken(ub.token,'https://example.test',true),/webhook_result_unresolved/);await assert.rejects(bots.connectForToken(ub.token,'654321:'+'d'.repeat(35)),/webhook_result_unresolved/);
 const login=await store.login('first_manager','test-password');assert.equal(login.status,200);assert.deepEqual(await bots.beginWebhookForToken(login.token,'https://example.test',true),{status:'already_confirmed'});
 const state=(await pool.query('SELECT organization_id,status FROM crm_org_experiment.webhook_attempts ORDER BY organization_id')).rows;assert.deepEqual(state,[{organization_id:'first',status:'confirmed'},{organization_id:other,status:'unknown'}]);
 const audit=await store.transact('first',s=>s.audit);assert(audit.some(x=>x.action==='experimental_webhook_requested'));assert(audit.some(x=>x.action==='experimental_webhook_confirmed'));assert(!JSON.stringify(audit).includes(tokenA));assert(!JSON.stringify(audit).includes(pa.secret));
});

test('local webhook reservation and completion roll back atomically on audit error',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const state={updates:[],conversations:{},sends:{},jobs:[]},secret=await identity.passwordHash('test-password'),u=identity.bootstrap(state,{login:'test_manager',name:'Управляющий'},secret);await store.create('first','Первая',state);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connectForToken(u.token,'123456:'+'a'.repeat(35));
 await pool.query("CREATE FUNCTION crm_org_experiment.fail_hook_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF jsonb_array_length(NEW.payload->'audit') > jsonb_array_length(OLD.payload->'audit') THEN RAISE EXCEPTION 'forced_hook_audit_failure'; END IF; RETURN NEW; END $$");await pool.query('CREATE TRIGGER fail_hook_audit BEFORE UPDATE ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_hook_audit()');
 await assert.rejects(bots.beginWebhookForToken(u.token,'https://example.test',true),/forced_hook_audit_failure/);assert.equal((await pool.query('SELECT count(*) n FROM crm_org_experiment.webhook_attempts')).rows[0].n,'0');
 await pool.query('DROP TRIGGER fail_hook_audit ON crm_org_experiment.organizations');const attempt=await bots.beginWebhookForToken(u.token,'https://example.test',true);
 await pool.query('CREATE TRIGGER fail_hook_audit BEFORE UPDATE ON crm_org_experiment.organizations FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_hook_audit()');await assert.rejects(bots.finishWebhook(attempt,'confirmed'),/forced_hook_audit_failure/);assert.equal((await pool.query('SELECT status FROM crm_org_experiment.webhook_attempts')).rows[0].status,'pending');
 await pool.query('DROP TRIGGER fail_hook_audit ON crm_org_experiment.organizations');assert.equal(await bots.finishWebhook(attempt,'failed'),true);const retry=await bots.beginWebhookForToken(u.token,'https://example.test',true);assert.notEqual(retry.operationId,attempt.operationId);assert.equal(await bots.finishWebhook(attempt,'confirmed'),false);assert.equal(await bots.finishWebhook(retry,'confirmed'),true);
});

test('simulated webhook activation completes per clinic and never retries ambiguous results',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalWebhookSimulation}=require('../src/integrations/experimental-webhook-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const ta='123456:'+'a'.repeat(35),tb='654321:'+'b'.repeat(35);await bots.connectForToken(ua.token,ta);await bots.connectForToken(ub.token,tb);
 let notify,release;const entered=new Promise(r=>{notify=r;}),gate=new Promise(r=>{release=r;}),calls=[];t.after(()=>release());
 const simulation=openExperimentalWebhookSimulation({bots,simulateSetWebhook:async req=>{calls.push(req);if(req.token===ta){notify();await gate;return {ok:true};}throw Error('synthetic network uncertainty');}});
 const first=simulation.activate(ua.token,'https://example.test',true);await entered;assert.equal((await pool.query("SELECT status FROM crm_org_experiment.webhook_attempts WHERE organization_id='first'")).rows[0].status,'pending');await assert.rejects(bots.connectForToken(ua.token,'123456:'+'c'.repeat(35)),/webhook_result_unresolved/);
 assert.deepEqual(await simulation.activate(ub.token,'https://example.test',true),{status:'unknown'});release();assert.deepEqual(await first,{status:'confirmed'});assert.equal(calls.length,2);assert(calls.every(x=>x.dropPendingUpdates===false));assert.notEqual(calls[0].url,calls[1].url);assert.notEqual(calls[0].secret,calls[1].secret);
 assert.deepEqual(await simulation.activate(ua.token,'https://example.test',true),{status:'already_confirmed'});await assert.rejects(simulation.activate(ub.token,'https://example.test',true),/webhook_result_unresolved/);assert.equal(calls.length,2);
 const rows=(await pool.query('SELECT * FROM crm_org_experiment.webhook_attempts')).rows;assert(!JSON.stringify(rows).includes(ta));assert(!JSON.stringify(rows).includes(tb));assert(!JSON.stringify(rows).includes(calls[0].secret));
});

test('simulated webhook activation keeps pending on database failure and does not retry',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalWebhookSimulation}=require('../src/integrations/experimental-webhook-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});t.after(()=>pool.end());await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const s={updates:[],conversations:{},sends:{},jobs:[]},secret=await identity.passwordHash('test-password'),u=identity.bootstrap(s,{login:'manager_test',name:'Управляющий'},secret);await store.create('first','Первая',s);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());await bots.connectForToken(u.token,'123456:'+'a'.repeat(35));
 await pool.query("CREATE FUNCTION crm_org_experiment.fail_hook_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status <> 'pending' THEN RAISE EXCEPTION 'forced_completion_failure'; END IF; RETURN NEW; END $$");await pool.query('CREATE TRIGGER fail_hook_completion BEFORE UPDATE ON crm_org_experiment.webhook_attempts FOR EACH ROW EXECUTE FUNCTION crm_org_experiment.fail_hook_completion()');
 let calls=0;const simulation=openExperimentalWebhookSimulation({bots,simulateSetWebhook:async()=>{calls++;return {ok:true};}});await assert.rejects(simulation.activate(u.token,'https://example.test',true),/forced_completion_failure/);await pool.query('DROP TRIGGER fail_hook_completion ON crm_org_experiment.webhook_attempts');
 assert.equal((await pool.query('SELECT status FROM crm_org_experiment.webhook_attempts')).rows[0].status,'pending');await assert.rejects(simulation.activate(u.token,'https://example.test',true),/webhook_result_unresolved/);assert.equal(calls,1);
});

test('incoming messages and handoff during AI generation preserve newer clinic work',{skip:!url,timeout:12000},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),secret=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'first_manager',name:'Первый'},secret),ub=identity.bootstrap(b,{login:'second_manager',name:'Второй'},secret);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const ba=await bots.connect('first','123456:'+'a'.repeat(35)),bb=await bots.connect(other,'654321:'+'b'.repeat(35));
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));const root='http://127.0.0.1:'+app.address().port;
 async function hook(bot,id,text){const r=await fetch(root+'/api/telegram/webhook/'+bot.route,{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':bot.secret},body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},text}})});assert.equal(r.status,200);}
 async function chat(token){const r=await fetch(root+'/api/telegram/conversations/42',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200);return r.json();}
 let started,release;const calls=[],replies=[];let gate=null,notify=null;
 const worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async history=>{calls.push(history);if(gate){notify();await gate;gate=null;}return {action:'reply',reply:history.includes('новое')?'Ответ на новое':'Устаревший ответ'};},simulateTelegram:async data=>{replies.push(data);return {status:'sent',messageId:100+replies.length};}});
 function pause(){started=new Promise(r=>{notify=r;});gate=new Promise(r=>{release=r;});return started;}
 await hook(ba,1,'первое сообщение');const ready=pause(),first=worker.runOnce('first');await ready;await hook(ba,2,'новое сообщение');release();assert.deepEqual(await first,{status:'stale'});assert.equal(replies.length,0);assert.equal((await chat(ua.token)).mode,'ai');assert.deepEqual(await worker.runOnce('first'),{status:'sent'});assert.equal(replies[0].text,'Ответ на новое');
 await hook(bb,1,'другой вопрос');const ready2=pause(),second=worker.runOnce(other);await ready2;await hook(bb,2,'Позовите администратора');release();assert.deepEqual(await second,{status:'stale'});assert.equal((await chat(ub.token)).mode,'waiting');assert.deepEqual(await worker.runOnce(other),{status:'sent'});const chat2=await chat(ub.token);assert.equal(chat2.mode,'waiting');assert.equal(chat2.messages.at(-1).author,'system');assert.match(chat2.messages.at(-1).text,/передан сотруднику/i);assert.equal(replies.length,2);
 assert.equal((await chat(ua.token)).messages.some(m=>m.text==='Позовите администратора'),false);
});

test('handoff notice invalidated by a newer message is safely recalculated before send',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalTenantAiClaim}=require('../src/workflow/experimental-tenant-ai-claim'),{openExperimentalTenantAiSimulation}=require('../src/workflow/experimental-tenant-ai-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const state={updates:[],conversations:{},sends:{},jobs:[]},u=identity.bootstrap(state,{login:'manager_test',name:'Управляющий'},await identity.passwordHash('test-password'));await store.create('first','Первая',state);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const bot=await bots.connect('first','123456:'+'a'.repeat(35)),creds=await bots.credentials('first');
 const scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));const root='http://127.0.0.1:'+app.address().port;
 async function hook(id,text){const r=await fetch(root+'/api/telegram/webhook/'+bot.route,{method:'POST',headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':bot.secret},body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:42,type:'private'},text}})});assert.equal(r.status,200);}
 await hook(1,'Позовите администратора');const queue=openExperimentalTenantAiClaim(store),task=await queue.claim('first',creds);assert.equal(task.kind,'notice');await hook(2,'не спрашивайте');assert.equal(await queue.reserve(task,task.reply),null);assert.equal(await queue.stop(task,'stale'),true);
 const sent=[],worker=openExperimentalTenantAiSimulation({store,bots,simulateAI:async()=>({action:'reply',reply:'Принято'}),simulateTelegram:async x=>{sent.push(x);return {status:'sent',messageId:100+sent.length};}});
 assert.deepEqual(await worker.runOnce('first'),{status:'sent'});assert.match(sent[0].text,/передан сотруднику/i);assert.doesNotMatch(sent[0].text,/как к вам обращаться|телефон/i);
 assert.deepEqual(await worker.runOnce('first'),{status:'sent'});const chat=await (await fetch(root+'/api/telegram/conversations/42',{headers:{authorization:'Bearer '+u.token}})).json();assert.equal(chat.mode,'waiting');assert.equal(chat.messages.filter(m=>m.author==='system').length,1);
});

test('local synthetic runtime rejects real credentials, Render and non-local databases',()=>{
 const {createLocalTenantRuntime}=require('../src/local-tenant-runtime'),base={CRM_LOCAL_SYNTHETIC_ONLY:'yes'};
 for(const env of [{},{...base,RENDER:'true'},{...base,TELEGRAM_BOT_TOKEN:'real-secret'},{...base,GEMINI_API_KEY:'real-secret'},{...base,GIGACHAT_AUTH_KEY:'real-secret'},{...base,OPENAI_API_KEY:'real-secret'}])assert.throws(()=>createLocalTenantRuntime({databaseUrl:'postgresql://127.0.0.1/crm_org_test',env}),/synthetic_runtime_only/);
 for(const databaseUrl of ['postgresql://remote.example/crm_org_test','postgresql://127.0.0.1/production','postgresql://127.0.0.1/crm_org_test?host=remote.example'])assert.throws(()=>createLocalTenantRuntime({databaseUrl,env:base}),/experimental_database_only/);
});

test('standalone local synthetic server supports two clinics and survives restart',{skip:!url,timeout:15000},async t=>{
 const {spawn}=require('node:child_process'),{once}=require('node:events'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const processes=new Set();t.after(()=>{for(const child of processes)child.kill('SIGKILL');});
 async function launch(){
  const child=spawn(process.execPath,['scripts/local-tenant-server.js'],{cwd:require('node:path').join(__dirname,'..'),env:{PATH:process.env.PATH,DATABASE_URL:url,CRM_LOCAL_SYNTHETIC_ONLY:'yes',PORT:'0'},stdio:['ignore','pipe','pipe']});processes.add(child);let stderr='',output='';child.stderr.on('data',b=>{stderr+=b;});
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('startup_timeout')),5000);child.once('exit',()=>{clearTimeout(timer);reject(Error('process_exited: '+stderr));});child.stdout.on('data',b=>{output+=b;const match=output.match(/http:\/\/127\.0\.0\.1:(\d+)/);if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);}});});return {child,base};
 }
 async function stop(child){child.kill('SIGTERM');const [code]=await once(child,'exit');processes.delete(child);assert.equal(code,0);}
 let runtime=await launch();async function req(path,{method='GET',token,data,hook}={}){const r=await fetch(runtime.base+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(hook?{'x-telegram-bot-api-secret-token':hook}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 const register=(login,name)=>req('/api/auth/register',{method:'POST',data:{organizationName:name,login,name:'Управляющий',password:'test-password'}});const [a,b]=await Promise.all([register('standalone_a','Первая'),register('standalone_b','Вторая')]);assert.equal(a.status,200);assert.equal(b.status,200);
 const tokenA=a.data.token,tokenB=b.data.token,botA='900001:test_'+'a'.repeat(30),botB='900002:test_'+'b'.repeat(30);
 assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:tokenA,data:{botToken:'123456:'+'a'.repeat(35)}})).status,400,'a real-looking Telegram token must be refused');
 assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:tokenA,data:{botToken:botA}})).status,200);assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:tokenB,data:{botToken:botB}})).status,200);
 const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());const bots=openExperimentalBots({databaseUrl:url,key:Buffer.alloc(32,0x73),verify:async()=>({})});await bots.ready;t.after(()=>bots.close());const orgA=await store.organizationForToken(tokenA),orgB=await store.organizationForToken(tokenB),ca=await bots.credentials(orgA),cb=await bots.credentials(orgB);
 const hook=(c,text)=>req('/api/telegram/webhook/'+c.route,{method:'POST',hook:c.secret,data:{update_id:10,message:{message_id:10,chat:{id:42,type:'private'},text}}});assert.equal((await hook(ca,'Сообщение первой')).status,200);assert.equal((await hook(cb,'Сообщение второй')).status,200);
 const deadline=Date.now()+4000;let chatA,chatB;do{chatA=await req('/api/telegram/conversations/42',{token:tokenA});chatB=await req('/api/telegram/conversations/42',{token:tokenB});if(chatA.data.messages?.length===2&&chatB.data.messages?.length===2)break;await new Promise(r=>setTimeout(r,20));}while(Date.now()<deadline);
 assert.deepEqual(chatA.data.messages.map(x=>x.text),['Сообщение первой','Здравствуйте! Чем могу помочь?']);assert.deepEqual(chatB.data.messages.map(x=>x.text),['Сообщение второй','Здравствуйте! Чем могу помочь?']);
 await stop(runtime.child);runtime=await launch();const logged=await req('/api/auth/login',{method:'POST',data:{login:'standalone_a',password:'test-password'}});assert.equal(logged.status,200);assert.deepEqual((await req('/api/telegram/conversations/42',{token:logged.data.token})).data.messages.map(x=>x.text),['Сообщение первой','Здравствуйте! Чем могу помочь?']);assert.equal((await bots.credentials(orgB)).token,botB);await stop(runtime.child);
});

test('local bot settings UI is manager-only, hides tokens and fences confirmed webhook',{skip:!url,timeout:12000},async t=>{
 const {createLocalTenantRuntime}=require('../src/local-tenant-runtime'),{JSDOM,ResourceLoader,VirtualConsole}=require('jsdom');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();
 const runtime=createLocalTenantRuntime({databaseUrl:url,env:{CRM_LOCAL_SYNTHETIC_ONLY:'yes'},intervalMs:100});const address=await runtime.start();t.after(()=>runtime.close());const root='http://127.0.0.1:'+address.port;
 class Local extends ResourceLoader{fetch(u,o){return u.startsWith(root+'/')?super.fetch(u,o):null;}}const errors=[],vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
 const dom=await JSDOM.fromURL(root+'/',{resources:new Local(),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:vc,beforeParse(w){w.fetch=(u,o)=>fetch(new URL(u,root),o);}});t.after(()=>dom.window.close());const w=dom.window,d=w.document;await new Promise(r=>w.addEventListener('load',r));
 async function wait(predicate){const deadline=Date.now()+2500;while(Date.now()<deadline){if(predicate())return;await new Promise(r=>setTimeout(r,10));}assert.fail('UI state did not appear');}
 await wait(()=>!d.getElementById('crm-register-toggle').hidden);d.getElementById('crm-register-toggle').click();d.getElementById('crm-register-clinic').value='Первая';d.getElementById('crm-login-name').value='Управляющий';d.getElementById('crm-login-username').value='ui_manager';d.getElementById('crm-login-password').value='test-password';await w.tgLogin();assert.equal(w.crmUser.role,'manager');
 await w.crmOpenAiSettings();await wait(()=>!d.getElementById('bot-settings').hidden&&!d.getElementById('bot-settings-save').disabled);assert.match(d.getElementById('bot-settings').textContent,/не вводите настоящие токены/i);assert.match(d.getElementById('bot-settings-status').textContent,/не сохранён/i);assert.equal(d.getElementById('bot-settings-webhook').disabled,true);
 const botToken='900001:test_'+'a'.repeat(30);d.getElementById('bot-settings-token').value=botToken;await w.crmSaveTestBot();assert.equal(d.getElementById('bot-settings-token').value,'');assert.match(d.getElementById('bot-settings-status').textContent,/бот сохранён/i);assert(!JSON.stringify(w.sessionStorage).includes(botToken));
 d.getElementById('bot-settings-confirm').checked=true;d.getElementById('bot-settings-confirm').dispatchEvent(new w.Event('change',{bubbles:true}));assert.equal(d.getElementById('bot-settings-webhook').disabled,false);await w.crmActivateTestWebhook();assert.match(d.getElementById('bot-settings-status').textContent,/подтверждена/i);assert.equal(d.getElementById('bot-settings-save').disabled,true);assert.equal(d.getElementById('bot-settings-webhook').disabled,true);
 await assert.rejects(w.crmApi('/api/telegram/test-bot','POST',{botToken:'900002:test_'+'b'.repeat(30)}),e=>e.status===409);
 d.getElementById('bot-settings-token').value='do-not-store-this';w.crmCloseAiSettings();assert.equal(d.getElementById('bot-settings-token').value,'');assert(!JSON.stringify(w.sessionStorage).includes('do-not-store-this'));
 const employee=await w.crmApi('/api/manage/staff','POST',{login:'ui_admin',name:'Администратор',password:'test-password',role:'administrator'});assert.equal(employee.user.role,'administrator');w.tgLogout();await new Promise(r=>setTimeout(r,30));d.getElementById('crm-login-username').value='ui_admin';d.getElementById('crm-login-password').value='test-password';await w.tgLogin();assert.equal(w.crmUser.role,'administrator');await assert.rejects(w.crmApi('/api/telegram/test-webhook'),e=>e.status===403);assert.equal(d.getElementById('bot-settings').hidden,true);
 w.tgLogout();await new Promise(r=>setTimeout(r,100));assert.deepEqual(errors,[]);
});

test('test-only webhook settings API refuses retries and replacement after uncertain outcome',{skip:!url},async t=>{
 const crypto=require('node:crypto'),identity=require('../src/workflow/identity'),{createServer}=require('../src/app'),{openExperimentalBots}=require('../src/storage/experimental-bot-registry'),{openExperimentalWebhookSimulation}=require('../src/integrations/experimental-webhook-simulation');
 const guard=openExperimentalStore(url);await guard.ready;await guard.close();const pool=new Pool({connectionString:url});await pool.query('DROP SCHEMA IF EXISTS crm_org_experiment CASCADE');await pool.end();const store=openExperimentalStore(url);await store.ready;t.after(()=>store.close());
 const a={updates:[],conversations:{},sends:{},jobs:[]},b=structuredClone(a),pw=await identity.passwordHash('test-password'),ua=identity.bootstrap(a,{login:'manager_a',name:'Первый'},pw),ub=identity.bootstrap(b,{login:'manager_b',name:'Второй'},pw),staff=identity.create(a,{login:'staff_a',name:'Сотрудник',role:'administrator',secret:pw},a.staffUsers[ua.user.id]),staffToken=identity.issue(a,a.staffUsers[staff.user.id]);await store.create('first','Первая',a);await store.create(other,'Вторая',b);
 const bots=openExperimentalBots({databaseUrl:url,key:crypto.randomBytes(32),verify:async token=>({id:Number(token.split(':')[0]),is_bot:true})});await bots.ready;t.after(()=>bots.close());const token='123456:'+'a'.repeat(35);await bots.connectForToken(ua.token,token);
 let sends=0;const simulatedWebhook=openExperimentalWebhookSimulation({bots,simulateSetWebhook:async()=>{sends++;throw Error('synthetic timeout');}}),scoped={ready:store.ready,kind:'experimental-postgres',transact:fn=>store.transact('first',fn),close:async()=>{}},app=createServer({testStore:scoped,testOrganizations:store,testBots:bots,testSimulatedAutoReply:true,testSimulatedWebhook:simulatedWebhook,env:{AI_AUTO_REPLY:'true'}});await app.ready;await new Promise(r=>app.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>app.close(r)));const root='http://127.0.0.1:'+app.address().port;
 async function req(path,{method='GET',token,data}={}){const r=await fetch(root+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}const path='/api/telegram/test-webhook';
 assert.equal((await req(path,{token:staffToken})).status,403);assert.deepEqual((await req(path,{token:ub.token})).data,{connected:false,webhookStatus:'not_configured'});assert.deepEqual((await req(path,{token:ua.token})).data,{connected:true,webhookStatus:'not_configured'});
 assert.equal((await req(path,{method:'POST',token:ua.token,data:{confirmed:true,baseUrl:'https://attacker.invalid'}})).status,400);assert.equal(sends,0);
 assert.deepEqual((await req(path,{method:'POST',token:ua.token,data:{confirmed:true}})).data,{status:'unknown'});assert.deepEqual((await req(path,{token:ua.token})).data,{connected:true,webhookStatus:'unknown'});assert.equal((await req(path,{method:'POST',token:ua.token,data:{confirmed:true}})).status,409);assert.equal((await req('/api/telegram/test-bot',{method:'POST',token:ua.token,data:{botToken:'123456:'+'b'.repeat(35)}})).status,409);assert.equal(sends,1);
 assert(!JSON.stringify((await req(path,{token:ua.token})).data).includes(token));assert.deepEqual((await req(path,{token:ub.token})).data,{connected:false,webhookStatus:'not_configured'});
});
