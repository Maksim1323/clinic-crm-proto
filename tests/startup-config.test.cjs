'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const path=require('node:path');

function start(env){
 return spawnSync(process.execPath,[path.join(__dirname,'..','src','server.js')],{
  encoding:'utf8',
  env:{PATH:process.env.PATH||'',...env}
 });
}

test('Render startup names the required PostgreSQL URL when it is missing',()=>{
 const result=start({RENDER:'true'});
 assert.equal(result.status,1);
 assert.match(result.stderr,/DATABASE_URL.*Internal Database URL.*same region|DATABASE_URL.*Internal Database URL.*том же регионе/i);
 assert.doesNotMatch(result.stderr,/configuration_unavailable/);
});

test('Render startup identifies retired Bot API variables without echoing environment values',()=>{
 const result=start({RENDER:'true',DATABASE_URL:'postgresql://synthetic:placeholder@127.0.0.1:5432/test',TELEGRAM_BOT_TOKEN:'synthetic-placeholder'});
 assert.equal(result.status,1);
 assert.match(result.stderr,/TELEGRAM_BOT_TOKEN.*TELEGRAM_WEBHOOK_SECRET/);
 assert.doesNotMatch(result.stderr,/synthetic:placeholder|synthetic-placeholder/);
});
