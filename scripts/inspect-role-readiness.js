'use strict';
// Counts only, from the compatibility row, in one repeatable-read transaction.
// No database rows are modified. This cannot detect active old Render instances,
// session requests already in flight, snapshots, copies, or direct DB readers.
const {Pool}=require('pg');
const sql=`WITH root AS (
 SELECT payload FROM public.clinic_state WHERE id=1
), users AS (
 SELECT key AS id,value AS item FROM root, LATERAL jsonb_each(CASE WHEN jsonb_typeof(payload->'staffUsers')='object' THEN payload->'staffUsers' ELSE '{}'::jsonb END)
), managers AS (SELECT id FROM users WHERE item->>'role'='manager'),
 tasks AS (SELECT value AS item FROM root,LATERAL jsonb_each(CASE WHEN jsonb_typeof(payload->'manualTasks')='object' THEN payload->'manualTasks' ELSE '{}'::jsonb END)),
 patients AS (SELECT value AS item FROM root,LATERAL jsonb_each(CASE WHEN jsonb_typeof(payload->'manualPatients')='object' THEN payload->'manualPatients' ELSE '{}'::jsonb END)),
 chats AS (SELECT value AS item FROM root,LATERAL jsonb_each(CASE WHEN jsonb_typeof(payload->'conversations')='object' THEN payload->'conversations' ELSE '{}'::jsonb END)),
 sessions AS (SELECT value AS item FROM root,LATERAL jsonb_each(CASE WHEN jsonb_typeof(payload->'staffSessions')='object' THEN payload->'staffSessions' ELSE '{}'::jsonb END)),
 config AS (SELECT CASE WHEN jsonb_typeof(payload->'aiSettingsVersions')='array' THEN payload->'aiSettingsVersions'->-1->'config' ELSE NULL END AS item FROM root),
 rules AS (SELECT value AS item FROM config,LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(item->'rules')='array' THEN item->'rules' ELSE '[]'::jsonb END))
 SELECT (SELECT count(*)::integer FROM users WHERE item->>'role'='manager' AND item->'active'='true'::jsonb) AS active_managers,
 (SELECT count(*)::integer FROM users WHERE item->>'role' IN ('administrator','curator','operator') AND item->'active'='true'::jsonb) AS active_nonmanager_staff,
 (SELECT count(*)::integer FROM tasks WHERE item->>'assigneeUserId' IN (SELECT id FROM managers) AND item->'done' IS DISTINCT FROM 'true'::jsonb) AS manager_open_tasks,
 (SELECT count(*)::integer FROM tasks WHERE item->>'assigneeUserId' IN (SELECT id FROM managers) AND item->'done'='true'::jsonb) AS manager_completed_tasks,
 (SELECT count(*)::integer FROM patients WHERE item->>'assigneeUserId' IN (SELECT id FROM managers)) AS manager_patient_assignments,
 (SELECT count(*)::integer FROM chats WHERE item->>'assigneeUserId' IN (SELECT id FROM managers)) AS manager_chat_assignments,
 (SELECT count(*)::integer FROM sessions WHERE item->>'userId' IN (SELECT id FROM managers)) AS manager_sessions_including_expired,
 (SELECT count(*)::integer FROM config WHERE item->>'defaultAssignee' IN (SELECT id FROM managers)) AS manager_default_ai_assignments,
 (SELECT count(*)::integer FROM rules WHERE item->>'assigneeUserId' IN (SELECT id FROM managers)) AS manager_rule_assignments,
 (SELECT count(*)::integer FROM root) AS compatibility_rows`;
async function inspect(pool){const client=await pool.connect();try{
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await client.query("SET LOCAL statement_timeout = '10s'");const present=(await client.query("SELECT to_regclass('public.clinic_state') IS NOT NULL AS present")).rows[0].present;if(!present)throw Error('missing_compatibility_state');const result=(await client.query(sql)).rows[0];if(result.compatibility_rows!==1)throw Error('missing_compatibility_state');await client.query('COMMIT');delete result.compatibility_rows;return {mode:'read_only_counts',counts:result,limitations:['only_compatibility_row','does_not_detect_running_old_instances','does_not_check_backups_or_inflight_requests']};
 }catch(e){try{await client.query('ROLLBACK');}catch(_){}throw e;}finally{client.release();}}
async function main(){if(!process.env.DATABASE_URL){console.error('Укажите DATABASE_URL в окружении.');process.exitCode=1;return;}const pool=new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:10000,max:1});try{console.log(JSON.stringify(await inspect(pool),null,2));}catch(_){console.error('Не удалось выполнить проверку доступности и прав чтения. Адрес и содержимое базы не выводятся.');process.exitCode=1;}finally{await pool.end();}}
if(require.main===module)main();
module.exports={inspect};
