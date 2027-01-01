'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const identity=require('../apps/api/src/workflow/identity');
const {createRuntimeServer}=require('../apps/api/src/server-bootstrap');

function fixture(){
 const state={updates:[],conversations:{},sends:{},jobs:[]};
 const created=identity.bootstrap(state,{login:'tenant_admin',name:'Tenant Manager'},{salt:'0'.repeat(32),hash:'0'.repeat(64)});
 let checks=0,closed=0,transactions=0;
 const store={
  ready:Promise.resolve(),kind:'synthetic-tenant',
  async check(){checks++;},
  async close(){closed++;},
  async transact(){throw Error('unscoped_tenant_transaction_forbidden');},
  async login(){return {status:401};},
  async register(){return {status:400,error:'Укажите название клиники.'};},
  async transactByToken(token,fn){
   transactions++;if(token!==created.token)throw Error('unauthorized');
   const user=identity.resolve(state,token);if(!user)throw Error('unauthorized');
   return fn(state,user);
  }
 };
 return {store,state,token:created.token,counts:()=>({checks,closed,transactions})};
}

test('runtime bootstrap requires an explicit mode and fails tenant configuration before opening a pool',()=>{
 let opens=0,created=0;
 const dependencies={openTenantConnection(){opens++;return fixture().store;},createApplication(){created++;return {};}};
 assert.throws(()=>createRuntimeServer({...dependencies,env:{}}),/storage_mode_required/);
 assert.throws(()=>createRuntimeServer({...dependencies,env:{CRM_STORAGE_MODE:'invalid'}}),/invalid_storage_mode/);
 assert.throws(()=>createRuntimeServer({...dependencies,env:{RENDER:'true',CRM_STORAGE_MODE:'legacy'}}),/legacy_storage_mode_forbidden/);
 assert.throws(()=>createRuntimeServer({...dependencies,env:{CRM_STORAGE_MODE:'tenant'}}),/tenant_database_url_required/);
 assert.throws(()=>createRuntimeServer({...dependencies,env:{CRM_STORAGE_MODE:'tenant',DATABASE_URL:'postgresql://db/clinic_test'}}),/tenant_database_name_required/);
 assert.throws(()=>createRuntimeServer({...dependencies,env:{CRM_STORAGE_MODE:'tenant',DATABASE_URL:'postgresql://db/clinic_test',TENANT_DATABASE_NAME:'clinic_test',CRM_STAFF_ACCESS_MODE:'restricted'}}),/tenant_restricted_staff_mode_not_supported/);
 assert.equal(opens,0);assert.equal(created,0);
});

test('legacy runtime is selected only explicitly in development and never opens tenant storage',()=>{
 let received=null,opens=0;
 const app=createRuntimeServer({env:{CRM_STORAGE_MODE:'legacy',NODE_ENV:'development'},createApplication:options=>{received=options;return {};},openTenantConnection(){opens++;throw Error('unexpected');}});
 assert.equal(app.storageMode,'legacy');assert.deepEqual(received,{env:{CRM_STORAGE_MODE:'legacy',NODE_ENV:'development'}});assert.equal(opens,0);
 assert.throws(()=>createRuntimeServer({env:{CRM_STORAGE_MODE:'legacy',NODE_ENV:'production'},createApplication:()=>{throw Error('should_not_run');}}),/legacy_storage_mode_forbidden/);
});

test('standard tenant bootstrap injects tenantStore and health/API use only the scoped store',async t=>{
 const f=fixture(),env={CRM_STORAGE_MODE:'tenant',DATABASE_URL:'postgresql://db.example/clinic_shared',TENANT_DATABASE_NAME:'clinic_shared'};let connectionOptions;
 const app=createRuntimeServer({env,openTenantConnection:options=>{connectionOptions=options;return f.store;}});
 assert.equal(app.storageMode,'tenant');assert.deepEqual(connectionOptions,{databaseUrl:env.DATABASE_URL,expectedDatabase:'clinic_shared',legacyDatabaseName:'clinic_shared',sharedExistingDatabase:true});
 await app.ready;await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise(resolve=>app.close(resolve));});
 const root='http://127.0.0.1:'+app.address().port;
 const health=await fetch(root+'/health').then(r=>r.json());assert.deepEqual(health,{status:'ok',mode:'tenant',storage:'synthetic-tenant'});assert.equal(f.counts().checks,1);
 assert.equal((await fetch(root+'/api/manual').then(r=>r.status)),401);
 const manual=await fetch(root+'/api/manual?tenant_id=client-value',{headers:{authorization:'Bearer '+f.token}}).then(r=>r.json());
 assert.equal(manual.user.id,Object.values(f.state.staffUsers)[0].id);assert.equal(manual.staff.length,1);assert.equal(f.counts().transactions,3);
 const status=await fetch(root+'/api/auth/status').then(r=>r.json());assert.equal(status.clinicNameRequired,true);assert.equal(status.registrationAvailable,true);assert.equal(status.configured,true);
});
