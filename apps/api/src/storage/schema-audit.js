'use strict';

// Read-only catalog and sentinel-data checks shared by the readiness endpoint
// and explicit database diagnostics. This module never creates or repairs DDL.
const {isDeepStrictEqual}=require('node:util');
const relational=require('./relational-state');
const CORE_COLUMNS={
 clinic_state:{id:['integer',true,'NEVER'],payload:['jsonb',true,'NEVER']},
 migration_meta:{id:['integer',true,'NEVER'],version:['integer',true,'NEVER'],legacy_hash:['text',true,'NEVER']},
 migration_backup:{id:['integer',true,'NEVER'],created_at:['timestamp with time zone',true,'NEVER'],payload:['jsonb',true,'NEVER']},
 roles:{code:['text',true,'NEVER'],label:['text',true,'NEVER']},
 patients:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],kind:['text',false,'ALWAYS'],entity_id:['text',false,'ALWAYS'],name:['text',false,'ALWAYS']},
 conversations:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],assignee_user_id:['text',false,'ALWAYS']},
 messages:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],conversation_id:['text',false,'ALWAYS'],sequence:['text',false,'ALWAYS'],sequence_num:['bigint',false,'ALWAYS']},
 tasks:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],patient_id:['text',false,'ALWAYS'],assignee_user_id:['text',false,'ALWAYS']},
 users:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],login:['text',false,'ALWAYS'],role:['text',false,'ALWAYS']},
 card_view_settings:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],entity_type:['text',false,'ALWAYS'],entity_id:['text',false,'ALWAYS']},
 audit_events:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER'],actor_id:['text',false,'ALWAYS'],action:['text',false,'ALWAYS'],occurred_at:['text',false,'ALWAYS']},
 state_parts:{record_key:['text',true,'NEVER'],payload:['jsonb',true,'NEVER']},
 schema_migrations:{version:['integer',true,'NEVER'],name:['text',true,'NEVER'],checksum:['text',true,'NEVER'],applied_at:['timestamp with time zone',true,'NEVER']}
};
const CORE_TABLES=Object.keys(CORE_COLUMNS).filter(table=>!['clinic_state'].includes(table));
const PRIMARY_KEYS=[
 ['public','clinic_state','clinic_state_pkey',['id']],
 ...['migration_meta','migration_backup','roles','patients','conversations','messages','tasks','users','card_view_settings','audit_events','state_parts','schema_migrations'].map(table=>['crm_v2',table,table==='schema_migrations'?'schema_migrations_pkey':table+'_pkey',[table==='roles'?'code':table==='schema_migrations'?'version':table==='migration_meta'||table==='migration_backup'?'id':'record_key']])
];
const REQUIRED_CHECKS=[
 ['public','clinic_state','clinic_state_id_check',['id=1']],
 ['crm_v2','migration_meta','migration_meta_id_check',['id=1']],
 ['crm_v2','migration_backup','migration_backup_id_check',['id=1']]
];
const REQUIRED_INDEXES=[
 ...PRIMARY_KEYS.map(([schema,_table,name,fields])=>[schema,name,true,true,fields]),
 ['crm_v2','crm_patients_name_idx',false,false,['name']],
 ['crm_v2','crm_messages_conversation_idx',false,false,['conversation_id','sequence_num']],
 ['crm_v2','crm_tasks_patient_idx',false,false,['patient_id']],
 ['crm_v2','crm_tasks_assignee_idx',false,false,['assignee_user_id']],
 ['crm_v2','crm_conversations_assignee_idx',false,false,['assignee_user_id']],
 ['crm_v2','crm_users_role_idx',false,false,['role']],
 ['crm_v2','crm_audit_actor_idx',false,false,['actor_id']],
 ['crm_v2','crm_patients_kind_entity_uidx',true,false,['kind','entity_id']],
 ['crm_v2','crm_messages_conversation_sequence_uidx',true,false,['conversation_id','sequence_num']]
];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=code=>{throw Error(code);};
function compact(value){return String(value||'').toLowerCase().replace(/::text/g,'').replace(/\s+/g,'').replace(/"/g,'');}
async function verifyPostgresAndDatabase(client,expectedDatabase){
 const result=await client.query("SELECT current_database() AS name,current_setting('server_version_num')::integer AS version_num,current_setting('server_version') AS version");
 const row=result.rows[0],version=Number(row?.version_num);
 if(result.rowCount!==1||row.name!==expectedDatabase)fail('tenant_database_mismatch');
 if(!Number.isSafeInteger(version)||version<180007||version>=190000)fail('postgres_version_unsupported');
 return {database:row.name,postgresVersion:row.version,postgresVersionNum:version};
}
async function verifyColumns(client){
 const tables=['clinic_state',...CORE_TABLES];
 const rows=await client.query(`SELECT table_schema,table_name,column_name,data_type,is_nullable,is_generated
  FROM information_schema.columns WHERE (table_schema='public' AND table_name='clinic_state')
    OR (table_schema='crm_v2' AND table_name=ANY($1::text[]))`,[CORE_TABLES]);
 for(const [table,columns] of Object.entries(CORE_COLUMNS)){
  const schema=table==='clinic_state'?'public':'crm_v2';
  for(const [column,[type,notNull,generated]] of Object.entries(columns)){
   const found=rows.rows.find(row=>row.table_schema===schema&&row.table_name===table&&row.column_name===column);
   if(!found||found.data_type!==type||(notNull&&found.is_nullable!=='NO')||found.is_generated!==generated)fail(table==='clinic_state'?'unsupported_clinic_state':'unsupported_crm_schema');
  }
 }
 return {tables:tables.length,columns:Object.values(CORE_COLUMNS).reduce((count,table)=>count+Object.keys(table).length,0)};
}
async function verifyConstraintsAndIndexes(client){
 const names=Object.keys(CORE_COLUMNS).filter(table=>table!=='clinic_state');
 const constraints=await client.query(`SELECT namespace_row.nspname AS schema_name,table_row.relname AS table_name,
  constraint_row.conname AS constraint_name,constraint_row.contype,constraint_row.convalidated,
  constraint_row.confdeltype,pg_get_constraintdef(constraint_row.oid,true) AS definition,
  ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.conkey) WITH ORDINALITY AS key(attnum,ordinality)
   JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.conrelid AND attribute.attnum=key.attnum ORDER BY key.ordinality) AS columns,
  referenced_namespace.nspname AS referenced_schema,referenced_table.relname AS referenced_table,
  ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.confkey) WITH ORDINALITY AS key(attnum,ordinality)
   JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.confrelid AND attribute.attnum=key.attnum ORDER BY key.ordinality) AS referenced_columns
  FROM pg_constraint AS constraint_row
  JOIN pg_class AS table_row ON table_row.oid=constraint_row.conrelid
  JOIN pg_namespace AS namespace_row ON namespace_row.oid=table_row.relnamespace
  LEFT JOIN pg_class AS referenced_table ON referenced_table.oid=constraint_row.confrelid
  LEFT JOIN pg_namespace AS referenced_namespace ON referenced_namespace.oid=referenced_table.relnamespace
  WHERE (namespace_row.nspname='public' AND table_row.relname='clinic_state')
    OR (namespace_row.nspname='crm_v2' AND table_row.relname=ANY($1::text[]))`,[names]);
 for(const [schema,table,name,fields] of PRIMARY_KEYS){
  if(!constraints.rows.some(row=>row.schema_name===schema&&row.table_name===table&&row.constraint_name===name&&row.contype==='p'&&row.convalidated===true&&same(row.columns,fields)))fail(schema==='public'?'unsupported_clinic_state':'unsupported_crm_schema');
 }
 const clinicCheck=constraints.rows.find(row=>row.schema_name==='public'&&row.table_name==='clinic_state'&&row.constraint_name==='clinic_state_id_check'&&row.contype==='c'&&row.convalidated===true);
 if(!clinicCheck||!compact(clinicCheck.definition).includes('id=1'))fail('unsupported_clinic_state');
 for(const [schema,table,name,fragments] of REQUIRED_CHECKS.slice(1)){
  const check=constraints.rows.find(row=>row.schema_name===schema&&row.table_name===table&&row.constraint_name===name&&row.contype==='c'&&row.convalidated===true);
  const definition=compact(check?.definition);
  if(!check||fragments.some(fragment=>!definition.includes(compact(fragment))))fail('unsupported_crm_schema');
 }
 const fk=constraints.rows.find(row=>row.schema_name==='crm_v2'&&row.table_name==='messages'&&row.constraint_name==='crm_messages_conversation_fk'&&row.contype==='f'&&row.convalidated===true);
 if(!fk||fk.confdeltype!=='c'||!same(fk.columns,['conversation_id'])||fk.referenced_schema!=='crm_v2'||fk.referenced_table!=='conversations'||!same(fk.referenced_columns,['record_key']))fail('unsupported_relational_schema_migration');
 const indexes=await client.query(`SELECT index_namespace.nspname AS schema_name,index_row.relname AS index_name,
  index_data.indisunique AS is_unique,index_data.indisprimary AS is_primary,index_data.indisvalid AS is_valid,
  index_data.indisready AS is_ready,
  ARRAY(SELECT pg_get_indexdef(index_data.indexrelid,key_number,true) FROM generate_series(1,index_data.indnkeyatts) AS key_number ORDER BY key_number) AS columns
  FROM pg_index AS index_data JOIN pg_class AS table_row ON table_row.oid=index_data.indrelid
  JOIN pg_namespace AS table_namespace ON table_namespace.oid=table_row.relnamespace
  JOIN pg_class AS index_row ON index_row.oid=index_data.indexrelid
  JOIN pg_namespace AS index_namespace ON index_namespace.oid=index_row.relnamespace
  WHERE (table_namespace.nspname='public' AND table_row.relname='clinic_state')
    OR (table_namespace.nspname='crm_v2' AND table_row.relname=ANY($1::text[]))`,[names]);
 for(const [schema,name,unique,primary,fields] of REQUIRED_INDEXES){
  const index=indexes.rows.find(row=>row.schema_name===schema&&row.index_name===name);
  if(!index||index.is_unique!==unique||index.is_primary!==primary||index.is_valid!==true||index.is_ready!==true||!same(index.columns,fields))fail(schema==='public'?'unsupported_clinic_state':'unsupported_crm_schema');
 }
 return {validatedPrimaryKeys:PRIMARY_KEYS.length,validatedIndexes:REQUIRED_INDEXES.length,validatedForeignKeys:1};
}
async function verifyStoredData(client,{deep=false}={}){
 const source=await client.query('SELECT payload,md5(payload::text) AS hash FROM public.clinic_state WHERE id=1');
 if(source.rowCount!==1||!source.rows[0].payload||typeof source.rows[0].payload!=='object'||Array.isArray(source.rows[0].payload))fail('legacy_state_missing');
 const meta=await client.query('SELECT version,legacy_hash FROM crm_v2.migration_meta WHERE id=1');
 if(meta.rowCount!==1||meta.rows[0].version!==1||meta.rows[0].legacy_hash!==source.rows[0].hash)fail('legacy_mirror_out_of_sync');
 const roundtrip=await client.query('SELECT payload=$1::jsonb AS same FROM public.clinic_state WHERE id=1',[JSON.stringify(source.rows[0].payload)]);
 if(roundtrip.rowCount!==1||roundtrip.rows[0].same!==true)fail('legacy_json_roundtrip_mismatch');
 const backup=await client.query('SELECT created_at FROM crm_v2.migration_backup WHERE id=1');
 if(backup.rowCount!==1)fail('legacy_backup_missing');
 const roles=await client.query('SELECT code FROM crm_v2.roles WHERE code=ANY($1::text[])',[['administrator','curator','manager']]);
 if(roles.rowCount!==3)fail('unsupported_crm_schema');
 if(deep){
  const maps=await relational.readMaps(client),joined=relational.join(maps);
  if(!isDeepStrictEqual(joined,source.rows[0].payload))fail('legacy_mirror_out_of_sync');
 }
 return {legacyStatePresent:true,relationalBackupPresent:true,roleCount:roles.rowCount,deepMirrorVerified:deep};
}
async function verifyCoreStorage(client,options={}){
 const columns=await verifyColumns(client),catalog=await verifyConstraintsAndIndexes(client),data=await verifyStoredData(client,options);
 return {...columns,...catalog,...data};
}
module.exports={CORE_COLUMNS,CORE_TABLES,PRIMARY_KEYS,REQUIRED_CHECKS,REQUIRED_INDEXES,verifyPostgresAndDatabase,verifyColumns,verifyConstraintsAndIndexes,verifyStoredData,verifyCoreStorage};
