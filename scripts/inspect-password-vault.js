'use strict';
// Read-only inventory. No ciphertext, user ids, passwords or connection URLs
// are returned. This does NOT remove vaults, WAL, backups or external exports.
const {Pool}=require('pg');
const places=[
 {name:'compatibility_state',table:'public.clinic_state',expr:"payload->'staffPasswordVault'",where:'id=1'},
 {name:'relational_state',table:'crm_v2.state_parts',expr:"payload->'extra'->'staffPasswordVault'",where:"record_key='root'"},
 {name:'migration_backup',table:'crm_v2.migration_backup',expr:"payload->'staffPasswordVault'",where:'id=1'}
];
async function inspect(pool){
 const client=await pool.connect();try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await client.query("SET LOCAL statement_timeout = '10s'");const locations=[];
  for(const p of places){const exists=(await client.query('SELECT to_regclass($1) IS NOT NULL AS present',[p.table])).rows[0].present;
   if(!exists){locations.push({location:p.name,tablePresent:false,vaultPresent:false,vaultType:null,entries:null});continue;}
   const query=`WITH v AS (SELECT ${p.expr} AS vault FROM ${p.table} WHERE ${p.where}) SELECT vault IS NOT NULL AS present, jsonb_typeof(vault) AS type, CASE WHEN jsonb_typeof(vault->'entries')='object' THEN (SELECT count(*)::integer FROM jsonb_object_keys(vault->'entries')) ELSE NULL END AS entries FROM v`;
   const row=(await client.query(query)).rows[0];locations.push({location:p.name,tablePresent:true,vaultPresent:row?.present===true,vaultType:row?.type||null,entries:row?.entries??null});
  }
  await client.query('COMMIT');return {mode:'read_only_inventory',locations,notInspected:['wal','database_snapshots','external_backups','exports','old_running_instances']};
 }catch(e){try{await client.query('ROLLBACK');}catch(_){}throw e;}finally{client.release();}
}
async function main(){if(!process.env.DATABASE_URL){console.error('Укажите DATABASE_URL в окружении.');process.exitCode=1;return;}const pool=new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:10000,max:1});try{console.log(JSON.stringify(await inspect(pool),null,2));}catch(_){console.error('Не удалось выполнить проверку доступности и прав чтения. Адрес и содержимое базы не выводятся.');process.exitCode=1;}finally{await pool.end();}}
if(require.main===module)main();
module.exports={inspect};
