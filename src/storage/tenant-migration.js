'use strict';
// Explicit, same-database migration operations for a frozen staging clone.
// This module is never imported by application startup and never schedules work.
const crypto=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const relational=require('./relational-state');
const {tenantIndexes}=require('./tenant-store');
const {checkTenantSchema}=require('./tenant-connection');

const ORGANIZATION_ID=/^org_[a-f0-9]{32}$/;
const CONTROL_TABLE='crm_tenant.migration_control';
const CONTROL_COLUMNS=['id','organization_id','organization_name','status','source_sha256','initial_source_sha256','source_payload','rollback_sha256','migrated_at','rolled_back_at'];
const MIGRATION_LOCK=735812762;
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const compareText=(a,b)=>a<b?-1:a>b?1:0;

function canonicalJson(value){
 if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
 if(typeof value==='number'){
  if(!Number.isFinite(value))throw Error('invalid_json_value');
  return JSON.stringify(value);
 }
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 if(isRecord(value))return '{'+Object.keys(value).sort(compareText).map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
 throw Error('invalid_json_value');
}
function checksum(value){return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');}
function validateMapping({organizationId,organizationName}){
 if(typeof organizationId!=='string'||!ORGANIZATION_ID.test(organizationId))throw Error('invalid_organization_id');
 if(typeof organizationName!=='string'||!organizationName.trim()||organizationName.trim().length>120||/[\x00-\x1f\x7f]/.test(organizationName))throw Error('invalid_organization_name');
 return {organizationId,organizationName:organizationName.trim()};
}
function idOf(value){return isRecord(value)&&own(value,'id')?value.id:null;}
function stateInventory(state){
 if(!isRecord(state))throw Error('invalid_source_state');
 const entities={};
 for(const key of Object.keys(state).sort(compareText)){
  const value=state[key];
  if(Array.isArray(value)){
   const ids=value.map(idOf),positions=value.map((_,index)=>index);
   entities[key]={kind:'array',count:value.length,keysSha256:checksum(positions),idsSha256:checksum(ids)};
  }else if(isRecord(value)){
   const keys=Object.keys(value).sort(compareText);
   entities[key]={kind:'map',count:keys.length,keysSha256:checksum(keys),idsSha256:checksum(keys)};
  }else{
   entities[key]={kind:value===null?'null':typeof value,count:value===null?0:1,keysSha256:checksum([]),idsSha256:checksum([])};
  }
 }
 if(isRecord(state.conversations)){
  const refs=[];
  for(const [conversationId,conversation] of Object.entries(state.conversations).sort(([a],[b])=>compareText(a,b))){
   if(!Array.isArray(conversation?.messages))continue;
   conversation.messages.forEach((message,index)=>refs.push({conversationId,index,id:idOf(message)}));
  }
  entities['conversations.messages']={kind:'nested-array',count:refs.length,keysSha256:checksum(refs.map(({conversationId,index})=>[conversationId,index])),idsSha256:checksum(refs.map(row=>row.id))};
 }
 const entityCounts=Object.fromEntries(Object.entries(entities).map(([key,value])=>[key,value.count]));
 const entityKeysSha256=checksum(Object.fromEntries(Object.entries(entities).map(([key,value])=>[key,value.keysSha256])));
 const entityIdsSha256=checksum(Object.fromEntries(Object.entries(entities).map(([key,value])=>[key,value.idsSha256])));
 return {rootKeyCount:Object.keys(state).length,entityCounts,entityKeysSha256,entityIdsSha256,entities,payloadSha256:checksum(state)};
}
function buildIndexPlan(state,organizationId){
 let indexes;
 try{indexes=tenantIndexes(state);}catch(error){return {ok:false,conflicts:[{entity:'tenant_state',reason:error?.message||'invalid_tenant_state'}],logins:[],sessions:[]};}
 const loginCounts=new Map();for(const [login] of indexes.logins)loginCounts.set(login,(loginCounts.get(login)||0)+1);
 const duplicates=[...loginCounts].filter(([,count])=>count>1).map(([login])=>checksum(login));
 const conflicts=duplicates.map(keySha256=>({entity:'logins',reason:'duplicate_normalized_login',keySha256}));
 const logins=indexes.logins.map(([login,userId])=>({login,organization_id:organizationId,user_id:userId})).sort((a,b)=>compareText(a.login,b.login)||compareText(a.user_id,b.user_id));
 const sessions=indexes.sessions.map(([tokenHash,userId])=>({token_hash:tokenHash,organization_id:organizationId,user_id:userId})).sort((a,b)=>compareText(a.token_hash,b.token_hash));
 return {ok:conflicts.length===0,conflicts,logins,sessions};
}
function rowPayload(row){return typeof row?.payload==='string'?JSON.parse(row.payload):row?.payload;}
function summarizeState(state,organizationId){
 const inventory=stateInventory(state),indexes=buildIndexPlan(state,organizationId);
 return { ...inventory,
  tenantIndexes:{valid:indexes.ok,conflicts:indexes.conflicts,loginCount:indexes.logins.length,sessionCount:indexes.sessions.length,
   loginsSha256:checksum(indexes.logins),sessionsSha256:checksum(indexes.sessions)}
 };
}
function sortedLoginRows(rows,organizationId){
 return rows.filter(row=>row.organization_id===organizationId).map(row=>({login:row.login,organization_id:row.organization_id,user_id:row.user_id})).sort((a,b)=>compareText(a.login,b.login)||compareText(a.user_id,b.user_id));
}
function sortedSessionRows(rows,organizationId){
 return rows.filter(row=>row.organization_id===organizationId).map(row=>({token_hash:row.token_hash,organization_id:row.organization_id,user_id:row.user_id})).sort((a,b)=>compareText(a.token_hash,b.token_hash));
}
function reconciliation({sourceState,organization,target,tenantSnapshot,organizationId,organizationName,schema}){
 const source=summarizeState(sourceState,organizationId),targetState=organization?rowPayload(organization):null;
 const actualLogins=sortedLoginRows(tenantSnapshot.logins||[],organizationId),actualSessions=sortedSessionRows(tenantSnapshot.sessions||[],organizationId);
 const expected=buildIndexPlan(targetState||{},organizationId),sourcePlan=buildIndexPlan(sourceState,organizationId);
 const sourceInventory=sourceState?stateInventory(sourceState):null,targetInventory=targetState?stateInventory(targetState):null;
 const checks={
  organization:!!organization&&organization.id===organizationId&&organization.name===organizationName,
  entityCounts:!!sourceInventory&&!!targetInventory&&checksum(sourceInventory.entityCounts)===checksum(targetInventory.entityCounts),
  entityKeys:!!sourceInventory&&!!targetInventory&&sourceInventory.entityKeysSha256===targetInventory.entityKeysSha256,
  entityIds:!!sourceInventory&&!!targetInventory&&sourceInventory.entityIdsSha256===targetInventory.entityIdsSha256,
  payloadChecksum:!!sourceInventory&&!!targetInventory&&sourceInventory.payloadSha256===targetInventory.payloadSha256,
  loginIndex:expected.ok&&checksum(expected.logins)===checksum(actualLogins),
  sessionIndex:expected.ok&&checksum(expected.sessions)===checksum(actualSessions),
  foreignKeys:!!schema&&schema.schemaVersion===1&&schema.validatedForeignKeys===2,
  sourceTenantReferences:sourcePlan.ok
 };
 const conflicts=Object.entries(checks).filter(([,ok])=>!ok).map(([check])=>({entity:'reconciliation',reason:check+'_mismatch'}));
 if(!sourcePlan.ok)conflicts.push(...sourcePlan.conflicts);
 if(!expected.ok)conflicts.push(...expected.conflicts);
 return {ok:Object.values(checks).every(Boolean),checks,conflicts,source,
  tenant:targetState?summarizeState(targetState,organizationId):null,
  indexes:{expectedLogins:sourcePlan.logins.length,actualLogins:actualLogins.length,expectedLoginSha256:checksum(sourcePlan.logins),actualLoginSha256:checksum(actualLogins),expectedSessions:sourcePlan.sessions.length,actualSessions:actualSessions.length,expectedSessionSha256:checksum(sourcePlan.sessions),actualSessionSha256:checksum(actualSessions)},
  foreignKeys:{schemaVersion:schema?.schemaVersion||null,validatedConstraints:schema?.validatedConstraints||0,validatedForeignKeys:schema?.validatedForeignKeys||0}
 };
}
async function readLegacyState(client,{lock=false}={}){
 const row=await client.query(`SELECT payload,md5(payload::text) AS hash FROM clinic_state WHERE id=1${lock?' FOR UPDATE':''}`);
 if(row.rowCount!==1)throw Error('legacy_state_missing');
 const meta=await client.query('SELECT version,legacy_hash FROM crm_v2.migration_meta WHERE id=1');
 if(meta.rowCount!==1||meta.rows[0].version!==1||meta.rows[0].legacy_hash!==row.rows[0].hash)throw Error('legacy_mirror_out_of_sync');
 const maps=await relational.readMaps(client),state=relational.join(maps);
 if(!isDeepStrictEqual(state,row.rows[0].payload))throw Error('legacy_mirror_out_of_sync');
 const exact=await client.query('SELECT payload=$1::jsonb AS same FROM clinic_state WHERE id=1',[JSON.stringify(state)]);
 if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('legacy_json_roundtrip_mismatch');
 return {state:structuredClone(state),maps,postgresHash:row.rows[0].hash,sha256:checksum(state)};
}
async function readMigrationControl(client){
 const exists=await client.query(`SELECT to_regclass('${CONTROL_TABLE}') AS table_name`);
 if(!exists.rows[0]?.table_name)return {tableExists:false,row:null};
 const columns=await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='crm_tenant' AND table_name='migration_control'");
 const names=new Set(columns.rows.map(row=>row.column_name));
 if(CONTROL_COLUMNS.some(name=>!names.has(name)))throw Error('unsupported_migration_control');
 const result=await client.query('SELECT id,organization_id,organization_name,status,source_sha256,initial_source_sha256,source_payload,rollback_sha256,migrated_at,rolled_back_at FROM crm_tenant.migration_control WHERE id=1');
 if(result.rowCount>1)throw Error('unsupported_migration_control');
 const row=result.rows[0]||null;
 if(row&&(!ORGANIZATION_ID.test(row.organization_id)||typeof row.organization_name!=='string'||!['migrated','rolled_back'].includes(row.status)||!/^([a-f0-9]{64})$/.test(row.source_sha256)||!/^([a-f0-9]{64})$/.test(row.initial_source_sha256)||!isRecord(row.source_payload)||checksum(row.source_payload)!==row.initial_source_sha256||(row.rollback_sha256!==null&&!/^([a-f0-9]{64})$/.test(row.rollback_sha256))||(row.status==='rolled_back'&&!row.rollback_sha256)))throw Error('unsupported_migration_control');
 return {tableExists:true,row};
}
async function readTenantSnapshot(client){
 const organizations=await client.query('SELECT id,name,payload,revision FROM crm_tenant.organizations ORDER BY id');
 const logins=await client.query('SELECT login,organization_id,user_id FROM crm_tenant.logins ORDER BY login');
 const sessions=await client.query('SELECT token_hash,organization_id,user_id FROM crm_tenant.sessions ORDER BY token_hash');
 const control=await readMigrationControl(client);
 return {organizations:organizations.rows.map(row=>({...row,payload:rowPayload(row)})),logins:logins.rows,sessions:sessions.rows,control};
}
function targetFor(tenant,organizationId){return tenant.organizations.find(row=>row.id===organizationId)||null;}
function targetDiagnostics(tenant,organizationId){
 const target=targetFor(tenant,organizationId);
 return {organizationCount:tenant.organizations.length,loginIndexCount:tenant.logins.length,sessionIndexCount:tenant.sessions.length,
  mappedOrganizationPresent:!!target,mappedOrganizationPayloadSha256:target?checksum(rowPayload(target)):null,
  mappedOrganizationIdSha256:target?checksum(target.id):null,controlTablePresent:tenant.control.tableExists,controlRowPresent:!!tenant.control.row};
}
function planMigration(source,tenant,mapping,schema){
 const conflicts=[],control=tenant.control.row,target=targetFor(tenant,mapping.organizationId);
 const plan=buildIndexPlan(source.state,mapping.organizationId);
 conflicts.push(...plan.conflicts);
 if(!control){
  if(tenant.organizations.length||tenant.logins.length||tenant.sessions.length)conflicts.push({entity:'tenant_target',reason:tenant.control.tableExists?'target_not_empty':'migration_control_missing'});
  return {status:conflicts.length?'conflict':'ready',database_changed:false,conflicts,mapping:{source:'public.clinic_state.payload',target:'crm_tenant.organizations.payload',organizationId:mapping.organizationId,organizationNameSha256:checksum(mapping.organizationName)},
   source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(tenant,mapping.organizationId),checks:{sourceMirrorVerified:true,sourceJsonRoundtripVerified:true,tenantSchemaVersion:schema.schemaVersion,foreignKeysValidated:schema.validatedForeignKeys}};
 }
 if(control.status!=='migrated'&&control.status!=='rolled_back')conflicts.push({entity:'migration_control',reason:'unsupported_status'});
 if(control.organization_id!==mapping.organizationId||control.organization_name!==mapping.organizationName)conflicts.push({entity:'migration_control',reason:'mapping_changed'});
 if(tenant.organizations.length!==1||!target)conflicts.push({entity:'tenant_target',reason:'expected_single_mapped_organization'});
 if(control.status==='rolled_back')conflicts.push({entity:'migration_control',reason:'rolled_back_requires_forward_fix'});
 if(control.status==='migrated'&&source.sha256!==control.source_sha256)conflicts.push({entity:'legacy_source',reason:'source_changed_since_cutover'});
 if(control.status==='migrated'&&target){
  const current=reconciliation({sourceState:rowPayload(target),organization:target,tenantSnapshot:tenant,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!current.ok)conflicts.push({entity:'tenant_target',reason:'tenant_payload_or_indexes_inconsistent'});
 }
 return {status:conflicts.length?'conflict':'already_migrated',database_changed:false,conflicts,mapping:{source:'public.clinic_state.payload',target:'crm_tenant.organizations.payload',organizationId:mapping.organizationId,organizationNameSha256:checksum(mapping.organizationName)},
  source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(tenant,mapping.organizationId),checks:{sourceMirrorVerified:true,sourceJsonRoundtripVerified:true,tenantSchemaVersion:schema.schemaVersion,foreignKeysValidated:schema.validatedForeignKeys}};
}
async function readSnapshot(pool){
 const client=await pool.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const source=await readLegacyState(client),tenant=await readTenantSnapshot(client);
  await client.query('COMMIT');return {source,tenant};
 }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
}
async function dryRun(pool,{databaseName,organizationId,organizationName}){
 const mapping=validateMapping({organizationId,organizationName}),schema=await checkTenantSchema(pool,databaseName,true);
 const {source,tenant}=await readSnapshot(pool),plan=planMigration(source,tenant,mapping,schema);
 return {operation:'migrate',...plan,database_changed:false};
}
function createControlTableSql(){
 return `CREATE TABLE IF NOT EXISTS ${CONTROL_TABLE} (id integer PRIMARY KEY CHECK(id=1),organization_id text NOT NULL REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,organization_name text NOT NULL CHECK(length(organization_name) BETWEEN 1 AND 120),status text NOT NULL CHECK(status IN ('migrated','rolled_back')),source_sha256 text NOT NULL,initial_source_sha256 text NOT NULL,source_payload jsonb NOT NULL,rollback_sha256 text,migrated_at timestamptz NOT NULL DEFAULT now(),rolled_back_at timestamptz)`;
}
async function insertTenantIndexes(client,indexPlan){
 for(const row of indexPlan.logins)await client.query('INSERT INTO crm_tenant.logins(login,organization_id,user_id) VALUES($1,$2,$3)',[row.login,row.organization_id,row.user_id]);
 for(const row of indexPlan.sessions)await client.query('INSERT INTO crm_tenant.sessions(token_hash,organization_id,user_id) VALUES($1,$2,$3)',[row.token_hash,row.organization_id,row.user_id]);
}
async function beginWrite(client){
 await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
 await client.query('SELECT pg_advisory_xact_lock($1::bigint)',[MIGRATION_LOCK]);
 await client.query("SET LOCAL lock_timeout='10s'");
 await client.query("SET LOCAL statement_timeout='5min'");
 // Acquire all write-blocking locks before reading state so READ COMMITTED sees
 // the latest committed writer and then holds a stable, writer-free snapshot.
 // EXCLUSIVE (not SHARE ROW EXCLUSIVE) conflicts with the legacy SELECT ... FOR UPDATE lock on clinic_state. Locking source first makes any pre-existing legacy transaction finish before crm_v2 locks are acquired, avoiding a lock-order deadlock.
 await client.query('LOCK TABLE public.clinic_state,crm_v2.migration_meta,crm_v2.patients,crm_v2.conversations,crm_v2.messages,crm_v2.tasks,crm_v2.users,crm_v2.card_view_settings,crm_v2.audit_events,crm_v2.state_parts,crm_tenant.schema_version,crm_tenant.organizations,crm_tenant.logins,crm_tenant.sessions IN EXCLUSIVE MODE');
}
async function migrate(pool,{databaseName,organizationId,organizationName}){
 const mapping=validateMapping({organizationId,organizationName}),schema=await checkTenantSchema(pool,databaseName,true),client=await pool.connect();
 try{
  await beginWrite(client);const source=await readLegacyState(client,{lock:true}),tenant=await readTenantSnapshot(client),plan=planMigration(source,tenant,mapping,schema);
  if(plan.status==='conflict'){await client.query('ROLLBACK');return {operation:'migrate',...plan,database_changed:false};}
  if(plan.status==='already_migrated'){await client.query('COMMIT');return {operation:'migrate',...plan,database_changed:false};}
  await client.query(createControlTableSql());
  const indexPlan=buildIndexPlan(source.state,mapping.organizationId);
  await client.query('INSERT INTO crm_tenant.organizations(id,name,payload,revision) VALUES($1,$2,$3::jsonb,1)',[mapping.organizationId,mapping.organizationName,JSON.stringify(source.state)]);
  await insertTenantIndexes(client,indexPlan);
  const after=await readTenantSnapshot(client),organization=targetFor(after,mapping.organizationId);
  const verified=reconciliation({sourceState:source.state,organization,tenantSnapshot:after,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!verified.ok)throw Error('tenant_reconciliation_failed');
  await client.query(`INSERT INTO ${CONTROL_TABLE}(id,organization_id,organization_name,status,source_sha256,initial_source_sha256,source_payload) VALUES(1,$1,$2,'migrated',$3,$3,$4::jsonb)`,[mapping.organizationId,mapping.organizationName,source.sha256,JSON.stringify(source.state)]);
  const sourceAfter=await readLegacyState(client,{lock:true});if(sourceAfter.sha256!==source.sha256||sourceAfter.postgresHash!==source.postgresHash)throw Error('legacy_source_changed_during_migration');
  const finalTenant=await readTenantSnapshot(client);
  await client.query('COMMIT');
  return {operation:'migrate',status:'migrated',database_changed:true,mapping:{source:'public.clinic_state.payload',target:'crm_tenant.organizations.payload',organizationId:mapping.organizationId,organizationNameSha256:checksum(mapping.organizationName)},source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(finalTenant,mapping.organizationId),reconciliation:verified,conflicts:[]};
 }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
}
function rollbackConflicts(source,tenant,mapping,schema){
 const conflicts=[],control=tenant.control.row,target=targetFor(tenant,mapping.organizationId);
 if(!control)conflicts.push({entity:'migration_control',reason:'migration_not_found'});
 else{
  if(control.status!=='migrated')conflicts.push({entity:'migration_control',reason:'migration_not_active'});
  if(control.organization_id!==mapping.organizationId||control.organization_name!==mapping.organizationName)conflicts.push({entity:'migration_control',reason:'mapping_changed'});
  if(source.sha256!==control.source_sha256)conflicts.push({entity:'legacy_source',reason:'legacy_changed_after_cutover'});
 }
 if(tenant.organizations.length!==1||!target)conflicts.push({entity:'tenant_target',reason:'rollback_requires_single_mapped_organization'});
 if(target){
  const check=reconciliation({sourceState:rowPayload(target),organization:target,tenantSnapshot:tenant,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!check.ok)conflicts.push({entity:'tenant_target',reason:'tenant_payload_or_indexes_inconsistent'});
 }
 return conflicts;
}
async function rollback(pool,{databaseName,organizationId,organizationName}){
 const mapping=validateMapping({organizationId,organizationName}),schema=await checkTenantSchema(pool,databaseName,true),client=await pool.connect();
 try{
  await beginWrite(client);const source=await readLegacyState(client,{lock:true}),tenant=await readTenantSnapshot(client),conflicts=rollbackConflicts(source,tenant,mapping,schema);
  if(conflicts.length){await client.query('ROLLBACK');return {operation:'rollback',status:'conflict',database_changed:false,conflicts,source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(tenant,mapping.organizationId)};}
  const control=tenant.control.row,target=targetFor(tenant,mapping.organizationId),targetState=rowPayload(target);
  await relational.save(client,source.maps,targetState);
  const sourceAfter=await readLegacyState(client,{lock:true}),tenantAfter=await readTenantSnapshot(client),organizationAfter=targetFor(tenantAfter,mapping.organizationId);
  const verified=reconciliation({sourceState:sourceAfter.state,organization:organizationAfter,tenantSnapshot:tenantAfter,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!verified.ok||sourceAfter.sha256!==checksum(targetState))throw Error('rollback_reconciliation_failed');
  const changed=await client.query(`UPDATE ${CONTROL_TABLE} SET status='rolled_back',rollback_sha256=$1,rolled_back_at=now() WHERE id=1 AND status='migrated'`,[sourceAfter.sha256]);
  if(changed.rowCount!==1)throw Error('migration_control_changed');
  const finalTenant=await readTenantSnapshot(client);
  await client.query('COMMIT');
  return {operation:'rollback',status:'rolled_back',database_changed:true,sourceBefore:summarizeState(source.state,mapping.organizationId),sourceAfter:summarizeState(sourceAfter.state,mapping.organizationId),tenant:targetDiagnostics(finalTenant,mapping.organizationId),reconciliation:verified,conflicts:[],rollbackBaselineSha256:control.source_sha256};
 }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
}
function forwardFixConflicts(source,tenant,mapping,schema){
 const conflicts=[],control=tenant.control.row,target=targetFor(tenant,mapping.organizationId);
 if(!control)conflicts.push({entity:'migration_control',reason:'rollback_not_found'});
 else{
  if(control.status!=='rolled_back')conflicts.push({entity:'migration_control',reason:'forward_fix_requires_rollback'});
  if(control.organization_id!==mapping.organizationId||control.organization_name!==mapping.organizationName)conflicts.push({entity:'migration_control',reason:'mapping_changed'});
  if(!control.rollback_sha256||!target||checksum(rowPayload(target))!==control.rollback_sha256)conflicts.push({entity:'tenant_target',reason:'tenant_changed_after_rollback'});
 }
 if(tenant.organizations.length!==1||!target)conflicts.push({entity:'tenant_target',reason:'forward_fix_requires_single_mapped_organization'});
 const indexPlan=buildIndexPlan(source.state,mapping.organizationId);conflicts.push(...indexPlan.conflicts);
 if(target){
  const targetCheck=reconciliation({sourceState:rowPayload(target),organization:target,tenantSnapshot:tenant,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!targetCheck.ok)conflicts.push({entity:'tenant_target',reason:'tenant_payload_or_indexes_inconsistent'});
 }
 return conflicts;
}
async function forwardFix(pool,{databaseName,organizationId,organizationName}){
 const mapping=validateMapping({organizationId,organizationName}),schema=await checkTenantSchema(pool,databaseName,true),client=await pool.connect();
 try{
  await beginWrite(client);const source=await readLegacyState(client,{lock:true}),tenant=await readTenantSnapshot(client),conflicts=forwardFixConflicts(source,tenant,mapping,schema);
  if(conflicts.length){await client.query('ROLLBACK');return {operation:'forward-fix',status:'conflict',database_changed:false,conflicts,source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(tenant,mapping.organizationId)};}
  const control=tenant.control.row,indexPlan=buildIndexPlan(source.state,mapping.organizationId);
  await client.query('DELETE FROM crm_tenant.sessions WHERE organization_id=$1',[mapping.organizationId]);
  await client.query('DELETE FROM crm_tenant.logins WHERE organization_id=$1',[mapping.organizationId]);
  await client.query('INSERT INTO crm_tenant.organizations(id,name,payload,revision) VALUES($1,$2,$3::jsonb,1) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,payload=EXCLUDED.payload,revision=crm_tenant.organizations.revision+1',[mapping.organizationId,mapping.organizationName,JSON.stringify(source.state)]);
  await insertTenantIndexes(client,indexPlan);
  const after=await readTenantSnapshot(client),organization=targetFor(after,mapping.organizationId),verified=reconciliation({sourceState:source.state,organization,tenantSnapshot:after,organizationId:mapping.organizationId,organizationName:mapping.organizationName,schema});
  if(!verified.ok)throw Error('forward_fix_reconciliation_failed');
  const changed=await client.query(`UPDATE ${CONTROL_TABLE} SET status='migrated',source_sha256=$1,rollback_sha256=NULL WHERE id=1 AND status='rolled_back' AND organization_id=$2`,[source.sha256,mapping.organizationId]);
  if(changed.rowCount!==1)throw Error('migration_control_changed');
  const sourceAfter=await readLegacyState(client,{lock:true});if(sourceAfter.sha256!==source.sha256||sourceAfter.postgresHash!==source.postgresHash)throw Error('legacy_source_changed_during_forward_fix');
  const finalTenant=await readTenantSnapshot(client);
  await client.query('COMMIT');
  return {operation:'forward-fix',status:'forward_fixed',database_changed:true,source:summarizeState(source.state,mapping.organizationId),target:targetDiagnostics(finalTenant,mapping.organizationId),reconciliation:verified,conflicts:[],previousRollbackSha256:control.rollback_sha256};
 }catch(error){try{await client.query('ROLLBACK');}catch(_){}throw error;}finally{client.release();}
}

module.exports={ORGANIZATION_ID,CONTROL_TABLE,canonicalJson,checksum,validateMapping,stateInventory,buildIndexPlan,summarizeState,reconciliation,readLegacyState,readTenantSnapshot,planMigration,dryRun,migrate,rollback,forwardFix};
