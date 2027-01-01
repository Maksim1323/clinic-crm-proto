'use strict';
// Startup checks use a query double. This does not test the PostgreSQL catalogs.
const {test}=require('node:test'),assert=require('node:assert/strict');const {openTenantConnection}=require('../apps/api/src/storage/tenant-connection');
const columns={schema_version:{id:'integer',version:'integer'},organizations:{id:'text',name:'text',payload:'jsonb',revision:'bigint'},logins:{login:'text',organization_id:'text',user_id:'text'},sessions:{token_hash:'text',organization_id:'text',user_id:'text'}};
function con(table,type,cols,referenced_table=null,referenced_columns=[]){return {table_name:table,contype:type,columns:cols,referenced_schema:referenced_table?'crm_tenant':null,referenced_table,referenced_columns};}
const constraints=[con('schema_version','p',['id']),con('organizations','p',['id']),con('logins','p',['login']),con('sessions','p',['token_hash']),con('logins','u',['organization_id','user_id']),con('logins','f',['organization_id'],'organizations',['id']),con('sessions','f',['organization_id','user_id'],'logins',['organization_id','user_id'])];
function mockPool(changes={}){const calls=[];let ended=0;return {calls,get ended(){return ended;},on(){},async end(){ended++;},async query(sql){calls.push(sql);if(sql==='SELECT 1')return {rowCount:1,rows:[{}]};throw Error('unexpected');},async connect(){return {async query(sql){calls.push(sql);if(sql.startsWith('SELECT current_database()'))return {rowCount:1,rows:[{name:changes.name||'new_db',legacy:changes.legacy||null}]};if(sql.startsWith('SELECT version'))return {rowCount:1,rows:[{version:1}]};if(sql.includes('information_schema.columns'))return {rows:Object.entries(columns).flatMap(([table,fields])=>Object.entries(fields).map(([column,type])=>({table_name:table,column_name:column,data_type:type,is_nullable:'NO'})))};if(sql.includes('FROM pg_constraint'))return {rows:changes.missing?constraints.slice(0,-1):constraints};return {rowCount:0,rows:[]};},release(){}};}};}
function open(pool){return openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:'old_db',PoolClass:class {constructor(){return pool;}}});}
test('tenant connection verifies schema without writing and forbids unscoped access',async()=>{
 const pool=mockPool(),runtime=open(pool);await runtime.ready;await runtime.check();await assert.rejects(runtime.transact(()=>null),/unscoped_tenant_transaction_forbidden/);assert(!pool.calls.some(s=>/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/.test(s)));assert(pool.calls.includes('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));await runtime.close();assert.equal(pool.ended,1);
});
test('tenant connection fails closed on legacy database or missing composite foreign key',async()=>{
 for(const changes of [{legacy:'clinic_state'},{name:'wrong'},{missing:true}]){
  const pool=mockPool(changes),runtime=open(pool);await assert.rejects(runtime.ready,/tenant_database_mismatch|unsupported_tenant_schema/);assert(pool.calls.includes('ROLLBACK'));assert.equal(pool.ended,1);
 }
 assert.throws(()=>openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'same',legacyDatabaseName:'same'}),/tenant_database_configuration_required/);
});
test('shared database connection requires explicit mode and a legacy store',async()=>{
 const pool=mockPool({legacy:'clinic_state'});const runtime=openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:'new_db',sharedExistingDatabase:true,PoolClass:class {constructor(){return pool;}}});await runtime.ready;await runtime.close();
 const missing=mockPool();const r=openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:'new_db',sharedExistingDatabase:true,PoolClass:class {constructor(){return missing;}}});await assert.rejects(r.ready,/tenant_database_mismatch/);
 assert.throws(()=>openTenantConnection({databaseUrl:'postgresql://dummy/new_db',expectedDatabase:'new_db',legacyDatabaseName:'old_db',sharedExistingDatabase:true}),/tenant_database_configuration_required/);
});
