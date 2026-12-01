'use strict';
// Isolated research store; deliberately cannot connect to production. This is
// NOT wired into the server and is NOT an access-control boundary by itself.
const {Pool}=require('pg');
const {isDeepStrictEqual}=require('node:util');
const {preview}=require('./tenant-migration-preview');
const ID=/^(?:first|org_[a-f0-9]{32})$/;
function openExperimentalStore(databaseUrl){
 let url;try{url=new URL(databaseUrl);}catch(_){throw Error('experimental_database_only');}
 if(!['postgres:','postgresql:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.pathname!=='/crm_org_test'||url.search||url.hash)throw Error('experimental_database_only');
 const pool=new Pool({connectionString:databaseUrl,max:6,connectionTimeoutMillis:10000});
 const ready=(async()=>{
  const c=await pool.connect();try{
   const r=await c.query('SELECT current_database() AS db, inet_server_addr()::text AS addr');
   if(r.rows[0].db!=='crm_org_test'||!['127.0.0.1/32','127.0.0.1','::1/128','::1'].includes(r.rows[0].addr))throw Error('experimental_database_only');
   await c.query('CREATE SCHEMA IF NOT EXISTS crm_org_experiment');
   await c.query('CREATE TABLE IF NOT EXISTS crm_org_experiment.organizations (id text PRIMARY KEY,name text NOT NULL,payload jsonb NOT NULL,revision bigint NOT NULL DEFAULT 0)');
  }finally{c.release();}
 })();
 async function create(id,name,source){
  await ready;
  if(!ID.test(id)||typeof name!=='string'||!name.trim()||name.length>120)throw Error('invalid_organization');
  const candidate=preview(source).organizations.first.state;
  const c=await pool.connect();try{
   await c.query('BEGIN');
   const r=await c.query('INSERT INTO crm_org_experiment.organizations(id,name,payload) VALUES($1,$2,$3::jsonb) RETURNING payload',[id,name.trim(),JSON.stringify(candidate)]);
   if(!isDeepStrictEqual(candidate,r.rows[0].payload))throw Error('roundtrip_mismatch');
   await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 async function transact(id,fn){
  await ready;if(!ID.test(id)||typeof fn!=='function')throw Error('invalid_organization');
  const c=await pool.connect();try{
   await c.query('BEGIN');const r=await c.query('SELECT payload FROM crm_org_experiment.organizations WHERE id=$1 FOR UPDATE',[id]);
   if(r.rowCount!==1)throw Error('organization_not_found');
   const state=r.rows[0].payload;
   // Do not accept values that were silently rounded while parsing JSONB.
   const equal=await c.query('SELECT payload=$2::jsonb AS same FROM crm_org_experiment.organizations WHERE id=$1',[id,JSON.stringify(state)]);
   if(!equal.rows[0].same)throw Error('roundtrip_mismatch');
   const value=fn(state);if(value&&typeof value.then==='function')throw Error('async_transaction_forbidden');
   preview(state);const out=await c.query('UPDATE crm_org_experiment.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[id,JSON.stringify(state)]);
   if(!isDeepStrictEqual(state,out.rows[0].payload))throw Error('roundtrip_mismatch');
   await c.query('COMMIT');return value;
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 return {ready,create,transact,close:()=>pool.end()};
}
module.exports={openExperimentalStore};
