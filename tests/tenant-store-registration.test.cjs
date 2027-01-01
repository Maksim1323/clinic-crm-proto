'use strict';
// Synthetic query double only: this verifies registration's SQL transaction
// shape, not PostgreSQL concurrency or production abuse resistance.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTenantStore}=require('../apps/api/src/storage/tenant-store');
const identity=require('../apps/api/src/workflow/identity');

function duplicate(constraint){const error=Error('duplicate key');error.code='23505';error.constraint=constraint;return error;}
function registrationPool({failOn=''}={}){
 const committed={organizations:new Map(),logins:new Map(),sessions:new Map()},queries=[];
 const cloneTables=source=>({organizations:new Map(source.organizations),logins:new Map(source.logins),sessions:new Map(source.sessions)});
 return {
  queries,
  snapshot:()=>cloneTables(committed),
  async query(){throw Error('unexpected_pool_query');},
  async connect(){
   let pending=null;
   return {
    async query(sql,args=[]){
     queries.push([sql,args]);
     if(sql==='BEGIN'){if(pending)throw Error('nested_transaction');pending=cloneTables(committed);return {rowCount:0,rows:[]};}
     if(sql.startsWith('INSERT INTO crm_tenant.organizations')){
      if(!pending)throw Error('transaction_required');const [id,name,json]=args;if(pending.organizations.has(id))throw duplicate('organizations_pkey');
      const payload=JSON.parse(json);pending.organizations.set(id,{name,payload});return {rowCount:1,rows:[{payload:structuredClone(payload)}]};
     }
     if(sql.startsWith('INSERT INTO crm_tenant.logins')){
      if(!pending)throw Error('transaction_required');if(failOn==='logins')throw Error('forced_login_index_failure');const [login,organizationId,userId]=args;
      if(pending.logins.has(login))throw duplicate('logins_pkey');pending.logins.set(login,{organizationId,userId});return {rowCount:1,rows:[]};
     }
     if(sql.startsWith('INSERT INTO crm_tenant.sessions')){
      if(!pending)throw Error('transaction_required');if(failOn==='sessions')throw Error('forced_session_index_failure');const [hash,organizationId,userId]=args;
      if(pending.sessions.has(hash))throw duplicate('sessions_pkey');pending.sessions.set(hash,{organizationId,userId});return {rowCount:1,rows:[]};
     }
     if(sql==='COMMIT'){if(!pending)throw Error('transaction_required');committed.organizations=pending.organizations;committed.logins=pending.logins;committed.sessions=pending.sessions;pending=null;return {rowCount:0,rows:[]};}
     if(sql==='ROLLBACK'){pending=null;return {rowCount:0,rows:[]};}
     throw Error('unexpected_query: '+sql);
    },
    release(){}
   };
  }
 };
}

test('tenant registration atomically creates a clinic, first manager, login and hash-only session',async()=>{
 const pool=registrationPool(),store=createTenantStore(pool),input={organizationName:'  Северная клиника  ',login:'First_Manager',name:'Первый управляющий',password:'safe-password-123'};
 const result=await store.register(input);assert.equal(result.status,200);assert.equal(result.user.role,'manager');assert.equal(result.user.login,input.login);assert.match(result.token,/^[a-zA-Z0-9_-]{43}$/);
 const tables=pool.snapshot();assert.equal(tables.organizations.size,1);assert.equal(tables.logins.size,1);assert.equal(tables.sessions.size,1);
 const [[organizationId,organization]]=Array.from(tables.organizations);assert.match(organizationId,/^org_[a-f0-9]{32}$/);assert.equal(organization.name,'Северная клиника');
 const manager=organization.payload.staffUsers[result.user.id];assert.equal(manager.role,'manager');assert.equal(manager.name,input.name);assert.equal(manager.login,input.login);assert(!JSON.stringify(organization.payload).includes(input.password));
 assert.deepEqual(tables.logins.get(input.login.toLowerCase()),{organizationId,userId:result.user.id});assert.deepEqual(tables.sessions.get(identity.hash(result.token)),{organizationId,userId:result.user.id});
 assert(!JSON.stringify(pool.queries).includes(result.token));assert(!JSON.stringify(tables).includes(result.token));
 const writes=pool.queries.map(([sql])=>sql).filter(sql=>/^(?:INSERT|COMMIT|ROLLBACK)/.test(sql));assert.deepEqual(writes.map(sql=>sql==='COMMIT'?'COMMIT':sql.split(' ').slice(0,2).join(' ')),['INSERT INTO','INSERT INTO','INSERT INTO','COMMIT']);
 const before=pool.queries.length;const invalid=await store.register({...input,organizationName:'   '});assert.equal(invalid.status,400);assert.equal(pool.queries.length,before);
 const duplicateLogin=await store.register({...input,organizationName:'Вторая клиника',login:'FIRST_MANAGER'});assert.equal(duplicateLogin.status,409);assert.equal(duplicateLogin.token,undefined);assert.deepEqual([...Object.values(pool.snapshot()).map(table=>table.size)],[1,1,1]);assert(pool.queries.some(([sql])=>sql==='ROLLBACK'));
});

test('tenant registration rolls back the new clinic if an index write fails',async()=>{
 const pool=registrationPool({failOn:'sessions'}),store=createTenantStore(pool);
 await assert.rejects(store.register({organizationName:'Не сохранена',login:'manager_two',name:'Управляющий',password:'safe-password-456'}),/forced_session_index_failure/);
 assert.deepEqual([...Object.values(pool.snapshot()).map(table=>table.size)],[0,0,0]);assert(pool.queries.some(([sql])=>sql==='ROLLBACK'));assert(!pool.queries.some(([sql])=>sql==='COMMIT'));
});
