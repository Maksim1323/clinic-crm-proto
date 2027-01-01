'use strict';
// Unit tests use an injected query double, not a database or a running server.
// They cannot demonstrate PostgreSQL concurrency or deployed tenant isolation.
const {test}=require('node:test');const assert=require('node:assert/strict');
const {initializeTenantSchema,createTenantStore}=require('../apps/api/src/storage/tenant-store');
const tenantSchema=require('../apps/api/src/storage/tenant-schema');
const identity=require('../apps/api/src/workflow/identity');
function schemaPool(info){const calls=[];return {calls,async connect(){return {query:async(sql)=>{calls.push(sql);if(sql.startsWith('SELECT current_database()'))return {rowCount:1,rows:[{version_table:null,tenant_objects:false,other_schemas:false,...info}]};return {rowCount:0,rows:[]};},release(){}};}};}
test('schema initialization refuses legacy, unexpected, or occupied databases before DDL',async()=>{
 for(const info of [{name:'wrong',legacy:null,other_tables:false},{name:'target',legacy:'clinic_state',other_tables:false},{name:'target',legacy:null,other_tables:true},{name:'target',legacy:null,other_tables:false,other_schemas:true}]){
  const p=schemaPool(info);await assert.rejects(initializeTenantSchema(p,'target'),/separate_empty_database_required|tenant_database_mismatch/);assert(p.calls.includes('ROLLBACK'));assert(!p.calls.some(q=>q.startsWith('CREATE')));
 }
});
function sessionPool(state,expectedToken){
 const id='org_'+'a'.repeat(32),uid=Object.keys(state.staffUsers)[0],queries=[];let payload=structuredClone(state);
 return {queries,async query(sql,args){queries.push([sql,args]);if(sql.includes('FROM crm_tenant.logins'))return args[0]===payload.staffUsers[uid].login.toLowerCase()?{rowCount:1,rows:[{organization_id:id,user_id:uid}]}:{rowCount:0,rows:[]};if(sql.startsWith('SELECT organization_id,user_id'))return args[0]===identity.hash(expectedToken)?{rowCount:1,rows:[{organization_id:id,user_id:uid}]}:{rowCount:0,rows:[]};throw Error('unexpected query');},
  async connect(){return {async query(sql,args=[]){queries.push([sql,args]);if(sql.startsWith('SELECT name,payload FROM')){assert.equal(args[0],id);return {rowCount:1,rows:[{name:'Север',payload:structuredClone(payload)}]};}if(sql.startsWith('SELECT payload='))return {rowCount:1,rows:[{same:true}]};if(sql.startsWith('UPDATE crm_tenant.organizations')){payload=JSON.parse(args[1]);return {rowCount:1,rows:[{payload:structuredClone(payload)}]};}return {rowCount:0,rows:[]};},release(){}};}};
}
test('session lookup uses only a token hash and resolves actor in the locked clinic',async()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[]};const made=identity.bootstrap(state,{login:'manager',name:'Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)}),pool=sessionPool(state,made.token),store=createTenantStore(pool);
 const result=await store.transactByToken(made.token,(s,u)=>{s.marker='owned';return u.role;});assert.equal(result,'manager');assert.equal(pool.queries[0][1][0],identity.hash(made.token));assert(!JSON.stringify(pool.queries).includes(made.token));
 await assert.rejects(store.transactByToken('not-a-token',()=>null),/unauthorized/);
 await assert.rejects(store.transactByToken(made.token,async()=>null),/async_transaction_forbidden/);assert(pool.queries.some(([sql])=>sql==='ROLLBACK'));
 state.staffSessions[identity.hash(made.token)].expiresAt=Date.now()-1;const expired=createTenantStore(sessionPool(state,made.token));await assert.rejects(expired.transactByToken(made.token,()=>null),/unauthorized/);
});

test('legacy state without jobs is exposed with an empty queue after exact JSON verification',async()=>{
 const state={updates:[],conversations:{},sends:{}},made=identity.bootstrap(state,{login:'manager',name:'Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)}),pool=sessionPool(state,made.token),store=createTenantStore(pool);
 assert.equal(await store.transactByToken(made.token,s=>Array.isArray(s.jobs)&&s.jobs.length===0),true);
 assert.equal(Object.hasOwn(state,'jobs'),false);
 assert(!pool.queries.some(([q])=>q.startsWith('UPDATE crm_tenant.organizations')));
});
test('unchanged reads do not rewrite tenant payload or session indexes',async()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[]},made=identity.bootstrap(state,{login:'manager',name:'Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)}),pool=sessionPool(state,made.token),store=createTenantStore(pool);
 assert.equal(await store.transactByToken(made.token,(_s,u)=>u.role),'manager');
 assert(!pool.queries.some(([q])=>/^(UPDATE|DELETE|INSERT) /.test(q)));
 await store.transactByToken(made.token,s=>{s.note='edited';});
 assert.equal(pool.queries.filter(([q])=>q.startsWith('UPDATE crm_tenant.organizations')).length,1);
 assert(!pool.queries.some(([q])=>/^(INSERT|DELETE) FROM crm_tenant\.(sessions|logins)/.test(q)||q.startsWith('INSERT INTO crm_tenant.sessions')||q.startsWith('INSERT INTO crm_tenant.logins')));
});
test('changing a login updates only dependent index entries in foreign-key-safe order',async()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[]},made=identity.bootstrap(state,{login:'manager',name:'Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)}),pool=sessionPool(state,made.token),store=createTenantStore(pool);
 await store.transactByToken(made.token,(_s,u)=>{u.login='renamed';});
 const writes=pool.queries.map(([q])=>q).filter(q=>/^(INSERT|DELETE) /.test(q));
 assert.equal(writes.length,4);assert.match(writes[0],/^DELETE FROM crm_tenant.sessions/);assert.match(writes[1],/^DELETE FROM crm_tenant.logins/);assert.match(writes[2],/^INSERT INTO crm_tenant.logins/);assert.match(writes[3],/^INSERT INTO crm_tenant.sessions/);
});

test('tenant schema DDL is versioned and scoped to the existing crm_tenant model',async()=>{
 assert.equal(tenantSchema.migrations.length,1);assert.equal(tenantSchema.migrations[0].version,1);assert.match(tenantSchema.checksum(tenantSchema.migrations[0]),/^[a-f0-9]{64}$/);
 assert(tenantSchema.migrations[0].statements.some(statement=>statement.includes('crm_tenant.organizations')));
 assert(tenantSchema.migrations[0].statements.some(statement=>statement.includes('crm_tenant.logins')));
 assert(tenantSchema.migrations[0].statements.some(statement=>statement.includes('crm_tenant.sessions')));
 const withoutLegacy=schemaPool({name:'target',legacy:null,other_tables:false});await assert.rejects(initializeTenantSchema(withoutLegacy,'target',{sharedExistingDatabase:true}),/legacy_database_required/);assert(!withoutLegacy.calls.some(query=>query.startsWith('CREATE')));
 const sharedNoOptIn=schemaPool({name:'target',legacy:'clinic_state',other_tables:true});await assert.rejects(initializeTenantSchema(sharedNoOptIn,'target'),/separate_empty_database_required/);assert(!sharedNoOptIn.calls.some(query=>query.startsWith('CREATE')));
});
test('tenant login requires and checks the clinic name under the organization lock',async()=>{
 const state={updates:[],conversations:{},sends:{},jobs:[]},secret=await identity.passwordHash('example-password'),made=identity.bootstrap(state,{login:'manager',name:'Manager'},secret),pool=sessionPool(state,made.token),store=createTenantStore(pool);
 assert.equal((await store.login('manager','example-password')).status,400);
 assert.equal((await store.login('manager','example-password','Другая')).status,401);
 const ok=await store.login('manager','example-password','  СЕВЕР ');assert.equal(ok.status,200);assert(ok.token);
 assert(pool.queries.some(([q])=>q.startsWith('SELECT name,payload FROM')&&q.endsWith('FOR UPDATE')));
});
