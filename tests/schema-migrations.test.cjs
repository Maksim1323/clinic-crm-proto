'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {apply,migrations,checksum}=require('../apps/api/src/storage/schema-migrations');

function fakeClient({rows=[],completeObjects=true}={}){
 const state={migrations:rows.map(row=>({...row})),statements:[],createdTable:false,completeObjects};
 return {state,async query(sql,values=[]){
  state.statements.push({sql,values});
  if(sql.startsWith('CREATE TABLE IF NOT EXISTS crm_v2.schema_migrations')){state.createdTable=true;return {rows:[],rowCount:0};}
  if(sql==='SELECT version,name,checksum FROM crm_v2.schema_migrations ORDER BY version')return {rows:state.migrations.map(row=>({...row})),rowCount:state.migrations.length};
  if(sql.startsWith('INSERT INTO crm_v2.schema_migrations')){
   state.migrations.push({version:values[0],name:values[1],checksum:values[2]});return {rows:[],rowCount:1};
  }
  if(sql.includes('FROM pg_constraint AS constraint_row'))return {rows:state.completeObjects?[{convalidated:true,confdeltype:'c',on_messages:true,references_conversations:true,columns:['conversation_id'],referenced_columns:['record_key']}]:[],rowCount:state.completeObjects?1:0};
  if(sql.includes('FROM pg_index AS index_data'))return {rows:state.completeObjects?[
   {index_name:'crm_patients_kind_entity_uidx',is_unique:true,columns:['kind','entity_id']},
   {index_name:'crm_messages_conversation_sequence_uidx',is_unique:true,columns:['conversation_id','sequence_num']}
  ]:[],rowCount:state.completeObjects?2:0};
  if(sql===migrations[0].statements.find(statement=>statement.startsWith('CREATE UNIQUE INDEX'))||migrations[0].statements.includes(sql))return {rows:[],rowCount:0};
  throw Error('unexpected_query');
 }};
}

test('versioned relational migration runs once and its checksum detects drift',async()=>{
 const client=fakeClient(),migration=migrations[0];
 const first=await apply(client);assert.deepEqual(first,{version:migration.version,applied:1});
 assert.equal(client.state.createdTable,true);assert.equal(client.state.migrations.length,1);
 assert.equal(client.state.migrations[0].checksum,checksum(migration));assert.match(client.state.migrations[0].checksum,/^[a-f0-9]{64}$/);
 assert.equal(client.state.statements.filter(item=>migration.statements.includes(item.sql)).length,migration.statements.length);
 const second=await apply(client);assert.deepEqual(second,{version:migration.version,applied:0});
 assert.equal(client.state.statements.filter(item=>migration.statements.includes(item.sql)).length,migration.statements.length,'a recorded migration is not replayed');
});

test('versioned relational migration fails closed on checksum drift or missing constraints',async()=>{
 const migration=migrations[0],drifted=fakeClient({rows:[{version:migration.version,name:migration.name,checksum:'0'.repeat(64)}]});
 await assert.rejects(apply(drifted),/unsupported_relational_schema_migration/);
 assert.equal(drifted.state.statements.some(item=>migration.statements.includes(item.sql)),false);
 const outOfOrder=fakeClient({rows:[{version:2,name:'future-migration',checksum:'f'.repeat(64)}]});
 await assert.rejects(apply(outOfOrder),/unsupported_relational_schema_migration/);
 assert.equal(outOfOrder.state.statements.some(item=>migration.statements.includes(item.sql)),false);
 const incomplete=fakeClient({completeObjects:false});
 await assert.rejects(apply(incomplete),/relational_schema_migration_incomplete/);
});
