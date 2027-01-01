'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const identity=require('../apps/api/src/workflow/identity');
const migration=require('../apps/api/src/storage/tenant-migration');
const command=require('../scripts/tenant-migration-rehearsal');

const organizationId='org_'+'a'.repeat(32),organizationName='Clinic Alpha';
function seededState(){
 const state={updates:[{id:'update-a',updateId:31}],conversations:{chatA:{id:'chatA',messages:[{id:'same-message',text:'synthetic one'},{id:'same-message',text:'synthetic two'}]}},sends:{sendA:{status:'pending'}},jobs:[{id:'job-a'}],manualPatients:{patientA:{id:'patientA',name:'Synthetic'}},manualTasks:{taskA:{id:'taskA',patientId:'patientA'}},audit:[{id:'audit-a',action:'synthetic'}],unknownFeature:{nested:[{id:'future-a'}]}};
 const made=identity.bootstrap(state,{login:'Manager_A',name:'Synthetic Manager'},{salt:'0'.repeat(32),hash:'a'.repeat(64)});
 assert.equal(made.status,200);return state;
}
function fakeTenant(){return {organizations:[],logins:[],sessions:[],control:{tableExists:false,row:null}};}
const schema={schemaVersion:1,validatedConstraints:7,validatedForeignKeys:2};

test('migration fingerprints preserve complete structure while exposing no clinical IDs or payloads',()=>{
 const state=seededState(),inventory=migration.stateInventory(state),summary=migration.summarizeState(state,organizationId),serialized=JSON.stringify(summary);
 assert.equal(inventory.payloadSha256,migration.checksum(state));assert.equal(inventory.entityCounts['conversations.messages'],2);assert.equal(inventory.entityCounts.manualPatients,1);assert.equal(inventory.entityCounts['unknownFeature'],1);
 assert(!serialized.includes('patientA'));assert(!serialized.includes('chatA'));assert(!serialized.includes('Synthetic'));assert.equal(summary.tenantIndexes.loginCount,1);assert.equal(summary.tenantIndexes.sessionCount,1);
 const reordered={};for(const key of Object.keys(state).reverse())reordered[key]=state[key];assert.equal(migration.checksum(state),migration.checksum(reordered));
});

test('mapping and index preflight fail closed on invalid or duplicate tenant keys',()=>{
 assert.throws(()=>migration.validateMapping({organizationId:'first',organizationName}),/invalid_organization_id/);
 assert.throws(()=>migration.validateMapping({organizationId,organizationName:'  '}),/invalid_organization_name/);
 const state=seededState(),user=Object.values(state.staffUsers)[0],secondId='u_'+'b'.repeat(32);
 state.staffUsers[secondId]={...structuredClone(user),id:secondId,login:user.login.toUpperCase()};
 const plan=migration.buildIndexPlan(state,organizationId);
 assert.equal(plan.ok,false);assert.equal(plan.conflicts[0].reason,'duplicate_normalized_login');assert(!JSON.stringify(plan).includes(user.login));
 const legacy={updates:[],conversations:{},sends:{}};assert.equal(migration.buildIndexPlan(legacy,organizationId).ok,true);
});

test('dry-run planner rejects occupied targets and recognizes an unchanged migration without overwriting it',()=>{
 const state=seededState(),source={state,sha256:migration.checksum(state)},fresh=migration.planMigration(source,fakeTenant(),{organizationId,organizationName},schema);
 assert.equal(fresh.status,'ready');assert.equal(fresh.database_changed,false);
 const occupied={...fakeTenant(),organizations:[{id:'org_'+'c'.repeat(32),name:'Other',payload:state,revision:'1'}]};
 assert.equal(migration.planMigration(source,occupied,{organizationId,organizationName},schema).status,'conflict');
 const updated=structuredClone(state);updated.manualPatients.patientB={id:'patientB',name:'Added in tenant mode'};
 const target={id:organizationId,name:organizationName,payload:updated,revision:'2'};
 const tenant={organizations:[target],logins:[],sessions:[],control:{tableExists:true,row:{id:1,organization_id:organizationId,organization_name:organizationName,status:'migrated',source_sha256:source.sha256}}};
 const indexPlan=migration.buildIndexPlan(updated,organizationId);tenant.logins=indexPlan.logins;tenant.sessions=indexPlan.sessions;
 const again=migration.planMigration(source,tenant,{organizationId,organizationName},schema);
 assert.equal(again.status,'already_migrated');assert.equal(again.database_changed,false);assert.deepEqual(again.conflicts,[]);
 tenant.control.row.status='rolled_back';assert.equal(migration.planMigration(source,tenant,{organizationId,organizationName},schema).status,'conflict');
});

test('staging command gates every write action and rejects unsafe connection options',()=>{
 const base={DATABASE_URL:'postgresql://operator:private@db.stage.example/crm_stage',TENANT_DATABASE_NAME:'crm_stage',TENANT_MIGRATION_ORGANIZATION_ID:organizationId,TENANT_MIGRATION_ORGANIZATION_NAME:organizationName};
 assert.equal(command.databaseName(base.DATABASE_URL),'crm_stage');assert.equal(command.isStagingName('crm_staging'),true);assert.equal(command.isStagingName('crm_prod'),false);
 assert.throws(()=>command.databaseName('postgresql://db.example/crm_stage?host=other.example'),/invalid_database_configuration/);
 assert.throws(()=>command.configuration(base),/staging_database_required/);
 assert.equal(command.configuration({...base,TENANT_MIGRATION_STAGING_CONFIRM:command.STAGING_CONFIRM}).action,'dry-run');
 assert.throws(()=>command.configuration({...base,TENANT_MIGRATION_ACTION:'migrate'}),/staging_database_required/);
 assert.throws(()=>command.configuration({...base,TENANT_MIGRATION_ACTION:'migrate',TENANT_MIGRATION_STAGING_CONFIRM:command.STAGING_CONFIRM}),/confirmation_required/);
 const approved={...base,TENANT_MIGRATION_ACTION:'migrate',TENANT_MIGRATION_STAGING_CONFIRM:command.STAGING_CONFIRM,TENANT_MIGRATION_CONFIRM:command.ACTION_CONFIRM.migrate,TENANT_MIGRATION_FREEZE_CONFIRM:command.FREEZE_CONFIRM};
 assert.equal(command.configuration(approved).action,'migrate');
 assert.throws(()=>command.configuration({...approved,DATABASE_URL:'postgresql://operator:private@db.example/crm_prod',TENANT_DATABASE_NAME:'crm_prod'}),/staging_database_required/);
});
