'use strict';

// This is the checked-in source of truth for crm_tenant's versioned DDL.
// Application startup only verifies it; explicit preparation/migration commands
// are the only callers allowed to apply these statements.
const crypto=require('node:crypto');

const migrations=[{
 version:1,
 name:'tenant-core-organizations-logins-sessions',
 statements:[
  'CREATE TABLE crm_tenant.schema_version (id integer PRIMARY KEY CHECK (id=1),version integer NOT NULL)',
  "CREATE TABLE crm_tenant.organizations (id text PRIMARY KEY CHECK (id ~ '^org_[a-f0-9]{32}$'),name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),payload jsonb NOT NULL,revision bigint NOT NULL DEFAULT 0)",
  'CREATE TABLE crm_tenant.logins (login text PRIMARY KEY,organization_id text NOT NULL REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,user_id text NOT NULL,UNIQUE(organization_id,user_id))',
  'CREATE TABLE crm_tenant.sessions (token_hash text PRIMARY KEY,organization_id text NOT NULL,user_id text NOT NULL,FOREIGN KEY (organization_id,user_id) REFERENCES crm_tenant.logins(organization_id,user_id) ON DELETE RESTRICT)',
  'INSERT INTO crm_tenant.schema_version(id,version) VALUES(1,1)'
 ]
}];
const sha256=value=>crypto.createHash('sha256').update(value).digest('hex');
function checksum(migration){return sha256(JSON.stringify({version:migration.version,name:migration.name,statements:migration.statements}));}
const MIGRATION_TABLE_SQL=`CREATE TABLE IF NOT EXISTS crm_tenant.schema_migrations (
 version integer PRIMARY KEY CHECK (version > 0),
 name text NOT NULL UNIQUE,
 checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
 applied_at timestamptz NOT NULL DEFAULT now()
)`;
const REQUIRED_COLUMNS={
 schema_migrations:{version:['integer',true],name:['text',true],checksum:['text',true],applied_at:['timestamp with time zone',true]},
 schema_version:{id:['integer',true],version:['integer',true]},
 organizations:{id:['text',true],name:['text',true],payload:['jsonb',true],revision:['bigint',true]},
 logins:{login:['text',true],organization_id:['text',true],user_id:['text',true]},
 sessions:{token_hash:['text',true],organization_id:['text',true],user_id:['text',true]}
};
const REQUIRED_CONSTRAINTS=[
 ['schema_migrations','p',['version'],null,null,[],''],['schema_migrations','u',['name'],null,null,[],''],
 ['schema_version','p',['id'],null,null,[],''],['organizations','p',['id'],null,null,[],''],
 ['logins','p',['login'],null,null,[],''],['sessions','p',['token_hash'],null,null,[],''],
 ['logins','u',['organization_id','user_id'],null,null,[],''],
 ['logins','f',['organization_id'],'crm_tenant','organizations',['id'],'r'],
 ['sessions','f',['organization_id','user_id'],'crm_tenant','logins',['organization_id','user_id'],'r']
];
const REQUIRED_CHECKS=[
 ['schema_migrations','schema_migrations_version_check',['version>0']],
 ['schema_migrations','schema_migrations_checksum_check',["checksum~'^[a-f0-9]{64}$'"]],
 ['schema_version','schema_version_id_check',['id=1']],
 ['organizations','organizations_id_check',["id~'^org_[a-f0-9]{32}$'"]],
 ['organizations','organizations_name_check',['length(name)>=1','length(name)<=120']]
];
const REQUIRED_INDEXES=[
 ['schema_migrations_pkey',true,true,['version']],['schema_migrations_name_key',true,false,['name']],
 ['schema_version_pkey',true,true,['id']],['organizations_pkey',true,true,['id']],
 ['logins_pkey',true,true,['login']],['logins_organization_id_user_id_key',true,false,['organization_id','user_id']],
 ['sessions_pkey',true,true,['token_hash']]
];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const error=code=>{throw Error(code);};
function canonicalDefinition(value){return String(value||'').toLowerCase().replace(/::text/g,'').replace(/\s+/g,'').replace(/"/g,'');}
function validateHistory(rows,{allowEmpty=false}={}){
 if(!Array.isArray(rows)||(!allowEmpty&&!rows.length))error('unsupported_tenant_schema');
 const known=new Map(migrations.map(migration=>[migration.version,migration]));
 for(let index=0;index<rows.length;index++){
  const row=rows[index],expected=known.get(row.version);
  if(row.version!==index+1||!expected||row.name!==expected.name||row.checksum!==checksum(expected))error('unsupported_tenant_schema');
 }
 return rows.length;
}
async function verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase=false,allowEmptyHistory=false}={}){
 const status=await client.query("SELECT current_database() AS name,to_regclass('public.clinic_state') AS legacy");
 if(status.rowCount!==1||status.rows[0].name!==expectedDatabase||(sharedExistingDatabase?!status.rows[0].legacy:status.rows[0].legacy!==null))error('tenant_database_mismatch');
 const version=await client.query('SELECT version FROM crm_tenant.schema_version WHERE id=1');
 if(version.rowCount!==1||version.rows[0].version!==migrations.at(-1).version)error('unsupported_tenant_schema');
 const columns=await client.query("SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='crm_tenant' AND table_name=ANY($1::text[])",[Object.keys(REQUIRED_COLUMNS)]);
 for(const [table,fields] of Object.entries(REQUIRED_COLUMNS))for(const [field,[type,notNull]] of Object.entries(fields)){
  const column=columns.rows.find(row=>row.table_name===table&&row.column_name===field);
  if(!column||column.data_type!==type||(notNull&&column.is_nullable!=='NO'))error('unsupported_tenant_schema');
 }
 const constraints=await client.query(`SELECT table_row.relname AS table_name,constraint_row.conname AS constraint_name,constraint_row.contype,
  constraint_row.convalidated,constraint_row.confdeltype,pg_get_constraintdef(constraint_row.oid,true) AS definition,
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
  WHERE namespace_row.nspname='crm_tenant' AND table_row.relname=ANY($1::text[])
 `,[Object.keys(REQUIRED_COLUMNS)]);
 for(const [table,type,fields,refSchema,refTable,refFields,deleteAction] of REQUIRED_CONSTRAINTS){
  if(!constraints.rows.some(row=>row.table_name===table&&row.contype===type&&row.convalidated===true&&same(row.columns,fields)&&
   (type!=='f'||row.referenced_schema===refSchema&&row.referenced_table===refTable&&same(row.referenced_columns,refFields)&&row.confdeltype===deleteAction)))error('unsupported_tenant_schema');
 }
 for(const [table,name,fragments] of REQUIRED_CHECKS){
  const row=constraints.rows.find(item=>item.table_name===table&&item.constraint_name===name&&item.contype==='c'&&item.convalidated===true);
  const definition=canonicalDefinition(row?.definition);
  if(!row||fragments.some(fragment=>!definition.includes(canonicalDefinition(fragment))))error('unsupported_tenant_schema');
 }
 const indexes=await client.query(`SELECT index_row.relname AS index_name,index_data.indisunique AS is_unique,
  index_data.indisprimary AS is_primary,index_data.indisvalid AS is_valid,index_data.indisready AS is_ready,
  ARRAY(SELECT pg_get_indexdef(index_data.indexrelid,key_number,true) FROM generate_series(1,index_data.indnkeyatts) AS key_number ORDER BY key_number) AS columns
  FROM pg_index AS index_data
  JOIN pg_class AS table_row ON table_row.oid=index_data.indrelid
  JOIN pg_namespace AS table_namespace ON table_namespace.oid=table_row.relnamespace
  JOIN pg_class AS index_row ON index_row.oid=index_data.indexrelid
  JOIN pg_namespace AS index_namespace ON index_namespace.oid=index_row.relnamespace
  WHERE table_namespace.nspname='crm_tenant' AND index_namespace.nspname='crm_tenant'
    AND table_row.relname=ANY($1::text[])
 `,[Object.keys(REQUIRED_COLUMNS)]);
 for(const [name,unique,primary,fields] of REQUIRED_INDEXES){
  const index=indexes.rows.find(row=>row.index_name===name);
  if(!index||index.is_unique!==unique||index.is_primary!==primary||index.is_valid!==true||index.is_ready!==true||!same(index.columns,fields))error('unsupported_tenant_schema');
 }
 const history=await client.query('SELECT version,name,checksum FROM crm_tenant.schema_migrations ORDER BY version');
 const historyVersion=history.rowCount===0&&allowEmptyHistory?0:validateHistory(history.rows);
 if(historyVersion!==0&&historyVersion!==version.rows[0].version)error('unsupported_tenant_schema');
 return {schemaVersion:version.rows[0].version,appliedMigrations:historyVersion,validatedConstraints:REQUIRED_CONSTRAINTS.length+REQUIRED_CHECKS.length,validatedIndexes:REQUIRED_INDEXES.length,validatedForeignKeys:2};
}
async function initializeTenantSchemaInTransaction(client,expectedDatabase,{sharedExistingDatabase=false}={}){
 if(typeof expectedDatabase!=='string'||!expectedDatabase||expectedDatabase.length>63||typeof sharedExistingDatabase!=='boolean')error('tenant_database_confirmation_required');
 await client.query('SELECT pg_advisory_xact_lock(735812761)');
 const db=await client.query("SELECT current_database() AS name,to_regclass('public.clinic_state') AS legacy,to_regclass('crm_tenant.schema_version') AS version_table,to_regclass('crm_tenant.schema_migrations') AS history_table,EXISTS (SELECT 1 FROM pg_class AS relation_row JOIN pg_namespace AS namespace_row ON namespace_row.oid=relation_row.relnamespace WHERE relation_row.relkind IN ('r','p','v','m','f','S') AND namespace_row.nspname NOT IN ('pg_catalog','information_schema','crm_tenant') AND namespace_row.nspname NOT LIKE 'pg_toast%' AND namespace_row.nspname NOT LIKE 'pg_temp_%') AS other_tables,EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','public','crm_tenant') AND nspname NOT LIKE 'pg_%') AS other_schemas,EXISTS (SELECT 1 FROM pg_class AS relation_row JOIN pg_namespace AS namespace_row ON namespace_row.oid=relation_row.relnamespace WHERE relation_row.relkind IN ('r','p','v','m','f','S') AND namespace_row.nspname='crm_tenant') AS tenant_objects");
 if(db.rowCount!==1||db.rows[0].name!==expectedDatabase)error('tenant_database_mismatch');
 if(sharedExistingDatabase){if(!db.rows[0].legacy)error('legacy_database_required');}
 else if(db.rows[0].legacy!==null||db.rows[0].other_tables!==false||db.rows[0].other_schemas!==false)error('separate_empty_database_required');
 const current=db.rows[0];
 if(current.version_table===null){
  if(current.tenant_objects!==false)error('unsupported_tenant_schema');
  await client.query('CREATE SCHEMA IF NOT EXISTS crm_tenant');
  await client.query(MIGRATION_TABLE_SQL);
  for(const migration of migrations){
   for(const statement of migration.statements)await client.query(statement);
   await client.query('INSERT INTO crm_tenant.schema_migrations(version,name,checksum) VALUES($1,$2,$3)',[migration.version,migration.name,checksum(migration)]);
  }
  await verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase});
  return {schemaVersion:migrations.at(-1).version,applied:migrations.length};
 }
 await client.query('CREATE SCHEMA IF NOT EXISTS crm_tenant');
 await client.query(MIGRATION_TABLE_SQL);
 const version=await client.query('SELECT version FROM crm_tenant.schema_version WHERE id=1');
 if(version.rowCount!==1||version.rows[0].version!==migrations.at(-1).version)error('unsupported_tenant_schema');
 const history=await client.query('SELECT version,name,checksum FROM crm_tenant.schema_migrations ORDER BY version');
 let baselineRecorded=false;
 if(history.rowCount===0){
  // Older explicit preparation created schema_version and the three live tables
  // but predated the checksummed ledger. Verify every real catalog object before
  // recording a baseline; never bless an incomplete or forged tenant schema.
  const baseline=await verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase,allowEmptyHistory:true});
  if(baseline.appliedMigrations!==0)error('unsupported_tenant_schema');
  const migration=migrations.at(-1);
  await client.query('INSERT INTO crm_tenant.schema_migrations(version,name,checksum) VALUES($1,$2,$3)',[migration.version,migration.name,checksum(migration)]);
  baselineRecorded=true;
 }else validateHistory(history.rows);
 const verified=await verifyTenantStructure(client,expectedDatabase,{sharedExistingDatabase});
 return {schemaVersion:verified.schemaVersion,applied:0,baselineRecorded};
}
async function transaction(pool,fn){
 const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}
 catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
async function initializeTenantSchema(pool,expectedDatabase,options={}){
 return transaction(pool,client=>initializeTenantSchemaInTransaction(client,expectedDatabase,options));
}
module.exports={migrations,checksum,REQUIRED_COLUMNS,REQUIRED_CONSTRAINTS,REQUIRED_CHECKS,REQUIRED_INDEXES,verifyTenantStructure,initializeTenantSchemaInTransaction,initializeTenantSchema};
