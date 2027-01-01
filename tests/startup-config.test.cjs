'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const path=require('node:path');

function start(env){
 return spawnSync(process.execPath,[path.join(__dirname,'..','apps','api','src','server.js')],{
  encoding:'utf8',
  env:{PATH:process.env.PATH||'',...env}
 });
}

test('ordinary startup requires an explicit storage mode',()=>{
 const result=start({RENDER:'true'});
 assert.equal(result.status,1);
 assert.match(result.stderr,/CRM_STORAGE_MODE/);
 assert.doesNotMatch(result.stderr,/DATABASE_URL|configuration_unavailable/);
});

test('tenant startup fails fast when DATABASE_URL or TENANT_DATABASE_NAME is missing',()=>{
 const missingUrl=start({RENDER:'true',CRM_STORAGE_MODE:'tenant'});
 assert.equal(missingUrl.status,1);assert.match(missingUrl.stderr,/DATABASE_URL/);
 const missingName=start({RENDER:'true',CRM_STORAGE_MODE:'tenant',DATABASE_URL:'postgresql://synthetic:placeholder@127.0.0.1:5432/clinic_test'});
 assert.equal(missingName.status,1);assert.match(missingName.stderr,/TENANT_DATABASE_NAME/);
 assert.doesNotMatch(missingName.stderr,/synthetic:placeholder/);
});

test('legacy storage is explicit and forbidden on Render/production',()=>{
 const render=start({RENDER:'true',CRM_STORAGE_MODE:'legacy'});
 assert.equal(render.status,1);assert.match(render.stderr,/Legacy storage запрещён/);
 const production=start({NODE_ENV:'production',CRM_STORAGE_MODE:'legacy'});
 assert.equal(production.status,1);assert.match(production.stderr,/Legacy storage запрещён/);
 const invalid=start({CRM_STORAGE_MODE:'postgres'});
 assert.equal(invalid.status,1);assert.match(invalid.stderr,/CRM_STORAGE_MODE должен быть tenant или legacy/);
});

test('tenant startup rejects retired Telegram settings without echoing values',()=>{
 for(const key of ['TELEGRAM_BOT_TOKEN','TELEGRAM_WEBHOOK_SECRET','TELEGRAM_WEBHOOK_BASE_URL','TENANT_BOT_ENCRYPTION_KEY']){
  const result=start({RENDER:'true',CRM_STORAGE_MODE:'tenant',DATABASE_URL:'postgresql://synthetic:placeholder@127.0.0.1:5432/clinic_test',TENANT_DATABASE_NAME:'clinic_test',[key]:'synthetic-placeholder'});
  assert.equal(result.status,1,key);
  assert.match(result.stderr,/TELEGRAM_BOT_TOKEN.*TELEGRAM_WEBHOOK_SECRET.*TELEGRAM_WEBHOOK_BASE_URL.*TENANT_BOT_ENCRYPTION_KEY/);
  assert.doesNotMatch(result.stderr,/synthetic:placeholder|synthetic-placeholder/);
 }
});
