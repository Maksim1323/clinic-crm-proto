'use strict';
// Staging only: no server route, no setWebhook and no outgoing messages.
// This registry must not be used until the rest of the tenant runtime exists.
const {isDeepStrictEqual}=require('node:util');
const identity=require('../workflow/identity');
const {verifyTelegramBot}=require('../integrations/telegram-bot-verification');
const {createTelegram}=require('../integrations/telegram');
const botCrypto=require('./tenant-bot-crypto');
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const CHECK_ORG='org_'+'0'.repeat(32),CHECK_BOT='99999',CHECK_TOKEN=CHECK_BOT+':'+'c'.repeat(32);
function checkKey(key,box){try{if(botCrypto.unseal(key,CHECK_ORG,CHECK_BOT,1,box)!==CHECK_TOKEN)throw Error();}catch(_){throw Error('bot_encryption_key_mismatch');}}
async function transaction(pool,fn){
 const c=await pool.connect();try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
// Separate, opt-in schema addition; does not call initializeTenantSchema and
// does not access the old clinic_state. Never called by the running app.
async function initializeBotSchema(pool,key){
 if(!Buffer.isBuffer(key)||key.length!==32)throw Error('bot_encryption_key_required');key=Buffer.from(key);
 return transaction(pool,async c=>{
  await c.query('SELECT pg_advisory_xact_lock(735812761)');
  const v=await c.query('SELECT version FROM crm_tenant.schema_version WHERE id=1 FOR UPDATE');if(v.rowCount!==1||v.rows[0].version!==1)throw Error('unsupported_tenant_schema');
  const found=await c.query("SELECT to_regclass('crm_tenant.bots') AS bots,to_regclass('crm_tenant.bot_schema_version') AS version_table");
  if(found.rowCount!==1)throw Error('unsupported_bot_schema');
  const f=found.rows[0];if(f.version_table){
   const version=await c.query('SELECT version,key_check FROM crm_tenant.bot_schema_version WHERE id=1 FOR UPDATE');
   if(version.rowCount!==1||version.rows[0].version!==1||!f.bots)throw Error('unsupported_bot_schema');checkKey(key,version.rows[0].key_check);return;
  }
  if(f.bots)throw Error('unsupported_bot_schema');
  await c.query('CREATE TABLE crm_tenant.bot_schema_version (id integer PRIMARY KEY CHECK(id=1),version integer NOT NULL,key_check jsonb NOT NULL)');
  await c.query("CREATE TABLE crm_tenant.bots (organization_id text PRIMARY KEY REFERENCES crm_tenant.organizations(id) ON DELETE RESTRICT,bot_id text NOT NULL UNIQUE CHECK(bot_id ~ '^[0-9]{5,15}$'),revision integer NOT NULL CHECK(revision>0),token_box jsonb NOT NULL,previous_webhook_present boolean NOT NULL,created_at timestamptz NOT NULL DEFAULT now())");
  const check=botCrypto.seal(key,CHECK_ORG,CHECK_BOT,1,CHECK_TOKEN);
  await c.query('INSERT INTO crm_tenant.bot_schema_version(id,version,key_check) VALUES(1,1,$1::jsonb)',[JSON.stringify(check)]);
 });
}
function createTenantBotRegistry({pool,key,external}){
 if(!pool||typeof pool.query!=='function'||typeof pool.connect!=='function'||!Buffer.isBuffer(key)||key.length!==32||typeof external!=='function')throw Error('invalid_bot_configuration');
 key=Buffer.from(key);
 async function ensureKey(){const r=await pool.query('SELECT version,key_check FROM crm_tenant.bot_schema_version WHERE id=1');if(r.rowCount!==1||r.rows[0].version!==1)throw Error('unsupported_bot_schema');checkKey(key,r.rows[0].key_check);}
 // Resolve the organization from a hashed session, never from request input.
 async function sessionReference(token){
  if(typeof token!=='string'||!TOKEN.test(token))throw Error('unauthorized');
  const result=await pool.query('SELECT organization_id,user_id FROM crm_tenant.sessions WHERE token_hash=$1',[identity.hash(token)]);
  if(result.rowCount!==1)throw Error('unauthorized');return result.rows[0];
 }
 async function lockedManager(ref,token,fn){
  return transaction(pool,async c=>{
   const result=await c.query('SELECT payload FROM crm_tenant.organizations WHERE id=$1 FOR UPDATE',[ref.organization_id]);if(result.rowCount!==1)throw Error('unauthorized');
   const state=result.rows[0].payload,exact=await c.query('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations WHERE id=$1',[ref.organization_id,JSON.stringify(state)]);
   if(exact.rowCount!==1||exact.rows[0].same!==true)throw Error('tenant_roundtrip_mismatch');
   const actor=identity.resolve(state,token);if(!actor||actor.id!==ref.user_id)throw Error('unauthorized');if(actor.role!=='manager')throw Error('forbidden');
   return fn(c,state,actor);
  });
 }
 async function stageForToken(sessionToken,botToken){
  const ref=await sessionReference(sessionToken);await ensureKey();
  // Before making a network request, require a current manager session and no
  // existing bot. Repeat these checks after Telegram responds under the lock.
  await lockedManager(ref,sessionToken,async c=>{const r=await c.query('SELECT 1 FROM crm_tenant.bots WHERE organization_id=$1',[ref.organization_id]);if(r.rowCount)throw Error('bot_replacement_requires_cutover');});
  const info=await verifyTelegramBot(botToken,external);
  let webhook;try{webhook=await createTelegram(external,botToken).getWebhookInfo();}catch(_){throw Error('webhook_inspection_failed');}
  if(webhook?.ok!==true||typeof webhook.result?.url!=='string'||webhook.result.url.length>4096)throw Error('webhook_inspection_failed');
  const previousWebhookPresent=webhook.result.url.length>0;
  try{return await lockedManager(ref,sessionToken,async(c,state,actor)=>{
   const old=await c.query('SELECT 1 FROM crm_tenant.bots WHERE organization_id=$1 FOR UPDATE',[ref.organization_id]);if(old.rowCount)throw Error('bot_replacement_requires_cutover');
   const revision=1,box=botCrypto.seal(key,ref.organization_id,info.id,revision,botToken);
   await c.query('INSERT INTO crm_tenant.bots(organization_id,bot_id,revision,token_box,previous_webhook_present) VALUES($1,$2,$3,$4::jsonb,$5)',[ref.organization_id,info.id,revision,JSON.stringify(box),previousWebhookPresent]);
   identity.audit(state,actor,'bot_staged','integration','telegram');
   const saved=await c.query('UPDATE crm_tenant.organizations SET payload=$2::jsonb,revision=revision+1 WHERE id=$1 RETURNING payload',[ref.organization_id,JSON.stringify(state)]);
   if(saved.rowCount!==1||!isDeepStrictEqual(saved.rows[0].payload,state))throw Error('tenant_roundtrip_mismatch');
   // This is a historical observation, not proof of current Telegram state.
   return {staged:true,previousWebhookPresent};
  });}catch(e){if(e.code==='23505'&&e.constraint==='bots_bot_id_key')throw Error('bot_already_connected');throw e;}
 }
 async function statusForToken(sessionToken){
  const ref=await sessionReference(sessionToken);await ensureKey();return lockedManager(ref,sessionToken,async c=>{
   const result=await c.query('SELECT previous_webhook_present FROM crm_tenant.bots WHERE organization_id=$1',[ref.organization_id]);
   return result.rowCount?{staged:true,previousWebhookPresent:result.rows[0].previous_webhook_present}:{staged:false};
  });
 }
 return {stageForToken,statusForToken};
}
module.exports={initializeBotSchema,createTenantBotRegistry};
