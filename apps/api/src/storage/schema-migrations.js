'use strict';

const crypto=require('node:crypto');
const coreRelations=require('./migrations/001-core-relations');
const migrations=[coreRelations];
for(let index=0;index<migrations.length;index++)if(migrations[index].version!==index+1)throw Error('invalid_relational_schema_migration_order');
const sha256=value=>crypto.createHash('sha256').update(value).digest('hex');
function checksum(migration){return sha256(JSON.stringify({version:migration.version,name:migration.name,statements:migration.statements}));}

async function apply(client){
 await client.query(`CREATE TABLE IF NOT EXISTS crm_v2.schema_migrations (
  version integer PRIMARY KEY CHECK (version > 0),
  name text NOT NULL UNIQUE,
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now()
 )`);
 const rows=await client.query('SELECT version,name,checksum FROM crm_v2.schema_migrations ORDER BY version');
 const applied=new Map(rows.rows.map(row=>[row.version,row]));
 const known=new Map(migrations.map(migration=>[migration.version,migration]));
 for(let index=0;index<rows.rows.length;index++){
  const row=rows.rows[index],expected=known.get(row.version);
  if(row.version!==index+1||!expected||row.name!==expected.name||row.checksum!==checksum(expected))throw Error('unsupported_relational_schema_migration');
 }
 let appliedNow=0;
 for(const migration of migrations){
  if(applied.has(migration.version))continue;
  const digest=checksum(migration);
  for(const statement of migration.statements)await client.query(statement);
  await client.query('INSERT INTO crm_v2.schema_migrations(version,name,checksum) VALUES($1,$2,$3)',[migration.version,migration.name,digest]);
  appliedNow++;
 }
 const foreignKey=await client.query(`
  SELECT convalidated,confdeltype,
    conrelid='crm_v2.messages'::regclass AS on_messages,
    confrelid='crm_v2.conversations'::regclass AS references_conversations,
    ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.conkey) WITH ORDINALITY AS key(attnum,ordinality)
      JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.conrelid AND attribute.attnum=key.attnum
      ORDER BY key.ordinality) AS columns,
    ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.confkey) WITH ORDINALITY AS key(attnum,ordinality)
      JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.confrelid AND attribute.attnum=key.attnum
      ORDER BY key.ordinality) AS referenced_columns
  FROM pg_constraint AS constraint_row
  WHERE constraint_row.conrelid='crm_v2.messages'::regclass
    AND constraint_row.conname='crm_messages_conversation_fk'
    AND constraint_row.contype='f'
 `);
 const indexes=await client.query(`
  SELECT index_class.relname AS index_name,index_data.indisunique AS is_unique,
    ARRAY(SELECT pg_get_indexdef(index_data.indexrelid,key_number,true)
      FROM generate_series(1,index_data.indnkeyatts) AS key_number ORDER BY key_number) AS columns
  FROM pg_index AS index_data
  JOIN pg_class AS index_class ON index_class.oid=index_data.indexrelid
  JOIN pg_namespace AS index_schema ON index_schema.oid=index_class.relnamespace
  WHERE index_schema.nspname='crm_v2'
    AND index_class.relname=ANY($1::text[])
 `,[['crm_patients_kind_entity_uidx','crm_messages_conversation_sequence_uidx']]);
 const byName=new Map(indexes.rows.map(row=>[row.index_name,row]));
 const patients=byName.get('crm_patients_kind_entity_uidx');
 const messages=byName.get('crm_messages_conversation_sequence_uidx');
 const fk=foreignKey.rows[0];
 if(!fk||fk.convalidated!==true||fk.confdeltype!=='c'||fk.on_messages!==true||fk.references_conversations!==true||
    JSON.stringify(fk.columns)!==JSON.stringify(['conversation_id'])||JSON.stringify(fk.referenced_columns)!==JSON.stringify(['record_key'])||
    !patients?.is_unique||JSON.stringify(patients.columns)!==JSON.stringify(['kind','entity_id'])||
    !messages?.is_unique||JSON.stringify(messages.columns)!==JSON.stringify(['conversation_id','sequence_num'])){
  throw Error('relational_schema_migration_incomplete');
 }
 return {version:migrations.at(-1).version,applied:appliedNow};
}
async function verify(client){
 const registry=await client.query("SELECT to_regclass('crm_v2.schema_migrations') AS table_name");
 if(!registry.rows[0]?.table_name)throw Error('unsupported_relational_schema_migration');
 const rows=await client.query('SELECT version,name,checksum FROM crm_v2.schema_migrations ORDER BY version');
 for(let index=0;index<rows.rows.length;index++){
  const row=rows.rows[index],expected=migrations[index];
  if(row.version!==index+1||!expected||row.name!==expected.name||row.checksum!==checksum(expected))throw Error('unsupported_relational_schema_migration');
 }
 if(rows.rowCount!==migrations.length)throw Error('unsupported_relational_schema_migration');
 const foreignKey=await client.query(`
  SELECT convalidated,confdeltype,
    conrelid='crm_v2.messages'::regclass AS on_messages,
    confrelid='crm_v2.conversations'::regclass AS references_conversations,
    ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.conkey) WITH ORDINALITY AS key(attnum,ordinality)
      JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.conrelid AND attribute.attnum=key.attnum
      ORDER BY key.ordinality) AS columns,
    ARRAY(SELECT attribute.attname::text FROM unnest(constraint_row.confkey) WITH ORDINALITY AS key(attnum,ordinality)
      JOIN pg_attribute AS attribute ON attribute.attrelid=constraint_row.confrelid AND attribute.attnum=key.attnum
      ORDER BY key.ordinality) AS referenced_columns
  FROM pg_constraint AS constraint_row
  WHERE constraint_row.conrelid='crm_v2.messages'::regclass
    AND constraint_row.conname='crm_messages_conversation_fk'
    AND constraint_row.contype='f'
 `);
 const indexes=await client.query(`
  SELECT index_class.relname AS index_name,index_data.indisunique AS is_unique,
    ARRAY(SELECT pg_get_indexdef(index_data.indexrelid,key_number,true)
      FROM generate_series(1,index_data.indnkeyatts) AS key_number ORDER BY key_number) AS columns
  FROM pg_index AS index_data
  JOIN pg_class AS index_class ON index_class.oid=index_data.indexrelid
  JOIN pg_namespace AS index_schema ON index_schema.oid=index_class.relnamespace
  WHERE index_schema.nspname='crm_v2'
    AND index_class.relname=ANY($1::text[])
 `,[['crm_patients_kind_entity_uidx','crm_messages_conversation_sequence_uidx']]);
 const byName=new Map(indexes.rows.map(row=>[row.index_name,row]));
 const patients=byName.get('crm_patients_kind_entity_uidx'),messages=byName.get('crm_messages_conversation_sequence_uidx'),fk=foreignKey.rows[0];
 if(!fk||fk.convalidated!==true||fk.confdeltype!=='c'||fk.on_messages!==true||fk.references_conversations!==true||
    JSON.stringify(fk.columns)!==JSON.stringify(['conversation_id'])||JSON.stringify(fk.referenced_columns)!==JSON.stringify(['record_key'])||
    !patients?.is_unique||JSON.stringify(patients.columns)!==JSON.stringify(['kind','entity_id'])||
    !messages?.is_unique||JSON.stringify(messages.columns)!==JSON.stringify(['conversation_id','sequence_num']))throw Error('relational_schema_migration_incomplete');
 return {version:migrations.at(-1).version,applied:rows.rowCount,validatedForeignKeys:1,validatedIndexes:2};
}
module.exports={apply,verify,migrations,checksum};
