'use strict';
// In-memory PostgreSQL-shaped double: exercises lifecycle, route ownership and
// duplicate handling, but does not replace the opt-in PostgreSQL integration.
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const box=require('../src/storage/tenant-bot-crypto'),identity=require('../src/workflow/identity');
const {createTenantBotRegistry}=require('../src/storage/tenant-bot-registry');
const orgA='org_'+'a'.repeat(32),orgB='org_'+'b'.repeat(32),key=crypto.randomBytes(32),
 tokenA='123456:'+'a'.repeat(35),rotatedTokenA='123456:'+'b'.repeat(35),tokenB='654321:'+'c'.repeat(35),
 CHECK_ORG='org_'+'0'.repeat(32),CHECK_BOT='99999',CHECK_TOKEN=CHECK_BOT+':'+'c'.repeat(32);
function manager(orgId,login,role='manager'){
 const state={updates:[],conversations:{},sends:{},jobs:[]};const made=identity.bootstrap(state,{login,name:'Менеджер'},{salt:'0'.repeat(32),hash:'0'.repeat(64)});state.staffUsers[made.user.id].role=role;
 return {organizationId:orgId,state,token:made.token,userId:made.user.id};
}
function cloneData(data){return {organizations:new Map([...data.organizations].map(([k,v])=>[k,structuredClone(v)])),sessions:new Map(data.sessions),bots:new Map([...data.bots].map(([k,v])=>[k,structuredClone(v)])),ownership:new Map(data.ownership),routes:new Map([...data.routes].map(([k,v])=>[k,structuredClone(v)])),updates:new Set(data.updates)};}
function fakePool(fixtures){
 let data={organizations:new Map(),sessions:new Map(),bots:new Map(),ownership:new Map(),routes:new Map(),updates:new Set()},tail=Promise.resolve(),queries=[];
 for(const f of fixtures){data.organizations.set(f.organizationId,{payload:structuredClone(f.state),revision:0});data.sessions.set(identity.hash(f.token),{organization_id:f.organizationId,user_id:f.userId});}
 const keyCheck=box.seal(key,CHECK_ORG,CHECK_BOT,1,CHECK_TOKEN);
 function snapshot(source=data){return cloneData(source);}
 async function outside(sql,args=[]){queries.push([sql,args]);
  if(sql.startsWith('SELECT version,key_check FROM crm_tenant.bot_schema_version'))return {rowCount:1,rows:[{version:2,key_check:keyCheck}]};
  if(sql.startsWith('SELECT to_regclass('))return {rowCount:1,rows:[{ownership:'crm_tenant.bot_ownership',routes:'crm_tenant.bot_routes',updates:'crm_tenant.bot_updates'}]};
  if(sql.startsWith('SELECT organization_id,user_id FROM crm_tenant.sessions')){const row=data.sessions.get(args[0]);return row?{rowCount:1,rows:[{...row}]}:{rowCount:0,rows:[]};}
  if(sql.startsWith('SELECT organization_id FROM crm_tenant.bot_routes')){const row=data.routes.get(args[0]);return row?{rowCount:1,rows:[{organization_id:row.organization_id}]}:{rowCount:0,rows:[]};}
  if(sql.startsWith('SELECT organization_id,bot_id,revision,token_box,status,operation_id,operation_kind,operation_started_at FROM crm_tenant.bots LIMIT 0')||sql.startsWith('SELECT route_id,organization_id,bot_id,revision,target_url,secret_box,secret_hash,status,operation_id,expires_at FROM crm_tenant.bot_routes LIMIT 0')||sql.startsWith('SELECT bot_id,update_id FROM crm_tenant.bot_updates LIMIT 0')||sql.startsWith('SELECT bot_id,organization_id FROM crm_tenant.bot_ownership LIMIT 0'))return {rowCount:0,rows:[]};
  throw Error('unexpected_pool_query: '+sql);
 }
 return {
  queries,inspect:()=>snapshot(),async query(sql,args){return outside(sql,args);},
  async connect(){let tx=null,unlock=null;return {async query(sql,args=[]){queries.push([sql,args]);
   if(sql==='BEGIN'){const previous=tail;let release;tail=new Promise(resolve=>{release=resolve;});await previous;unlock=release;tx=snapshot();return {rowCount:0,rows:[]};}
   if(sql==='COMMIT'){if(!tx)throw Error('transaction_required');data=tx;tx=null;unlock?.();unlock=null;return {rowCount:0,rows:[]};}
   if(sql==='ROLLBACK'){tx=null;unlock?.();unlock=null;return {rowCount:0,rows:[]};}
   if(!tx)throw Error('transaction_required');
   if(sql.startsWith('SELECT payload FROM crm_tenant.organizations')){const row=tx.organizations.get(args[0]);return row?{rowCount:1,rows:[{payload:structuredClone(row.payload)}]}:{rowCount:0,rows:[]};}
   if(sql.startsWith('SELECT payload=$2::jsonb AS same FROM crm_tenant.organizations')){const row=tx.organizations.get(args[0]);return {rowCount:row?1:0,rows:row?[{same:JSON.stringify(row.payload)===JSON.stringify(JSON.parse(args[1]))}]:[]};}
   if(sql.startsWith('SELECT organization_id,bot_id,revision,token_box,previous_webhook_present,status,operation_id,operation_kind,operation_started_at FROM crm_tenant.bots')){const row=tx.bots.get(args[0]);return row?{rowCount:1,rows:[structuredClone(row)]}:{rowCount:0,rows:[]};}
   if(sql.startsWith('SELECT route_id,target_url,revision,secret_box,secret_hash,status,operation_id,expires_at FROM crm_tenant.bot_routes')){const rows=[...tx.routes.values()].filter(r=>r.organization_id===args[0]&&r.bot_id===args[1]).sort((a,b)=>a.created_at-b.created_at);return {rowCount:rows.length,rows:structuredClone(rows)};}
   if(sql.startsWith('SELECT organization_id FROM crm_tenant.bot_ownership')){const owner=tx.ownership.get(args[0]);return owner?{rowCount:1,rows:[{organization_id:owner}]}:{rowCount:0,rows:[]};}
   if(sql.startsWith('INSERT INTO crm_tenant.bot_ownership')){const [botId,organizationId]=args;if(tx.ownership.has(botId))throw Object.assign(Error('unique'),{code:'23505',constraint:'bot_ownership_pkey'});tx.ownership.set(botId,organizationId);return {rowCount:1,rows:[]};}
   if(sql.startsWith('INSERT INTO crm_tenant.bots')){const [organizationId,botId,revision,tokenBox,previous,operationId,operationKind]=args;if(tx.bots.has(organizationId)||[...tx.bots.values()].some(b=>b.bot_id===botId))throw Object.assign(Error('unique'),{code:'23505',constraint:'bots_bot_id_key'});tx.bots.set(organizationId,{organization_id:organizationId,bot_id:botId,revision,token_box:JSON.parse(tokenBox),previous_webhook_present:previous,status:'pending',operation_id:operationId,operation_kind:operationKind,operation_started_at:new Date()});return {rowCount:1,rows:[]};}
   if(sql.startsWith('UPDATE crm_tenant.bots SET bot_id=$2')){const [organizationId,botId,revision,tokenBox,previous,operationId,operationKind]=args;const row=tx.bots.get(organizationId);if(!row)throw Error('missing_bot');if([...tx.bots.values()].some(b=>b.organization_id!==organizationId&&b.bot_id===botId))throw Object.assign(Error('unique'),{code:'23505',constraint:'bots_bot_id_key'});Object.assign(row,{bot_id:botId,revision,token_box:JSON.parse(tokenBox),previous_webhook_present:previous,status:'pending',operation_id:operationId,operation_kind:operationKind,operation_started_at:new Date()});return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bots SET status='pending',operation_id=$2")){const [organizationId,operationId]=args,row=tx.bots.get(organizationId);if(!row)return {rowCount:0,rows:[]};Object.assign(row,{status:'pending',operation_id:operationId,operation_kind:'disable',operation_started_at:new Date()});return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bots SET status='pending',operation_started_at=now()")){const [organizationId,operationId]=args,row=tx.bots.get(organizationId);if(!row)return {rowCount:0,rows:[]};Object.assign(row,{status:'pending',operation_started_at:new Date()});return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bots SET status='disabled',token_box=NULL")){const [organizationId,operationId]=args,row=tx.bots.get(organizationId);if(!row)return {rowCount:0,rows:[]};if(operationId&&row.operation_id!==operationId)return {rowCount:0,rows:[]};Object.assign(row,{status:'disabled',token_box:null,previous_webhook_present:false,operation_id:null,operation_kind:null,operation_started_at:null,revision:row.revision+1});return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bots SET status='active',operation_id=NULL")){const [organizationId,botId,operationId]=args,row=tx.bots.get(organizationId);if(!row||row.bot_id!==botId||row.operation_id!==operationId)return {rowCount:0,rows:[]};Object.assign(row,{status:'active',operation_id:null,operation_kind:null,operation_started_at:null});return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bots SET status='unknown'")){const [organizationId,operationId]=args,row=tx.bots.get(organizationId);if(!row||row.operation_id!==operationId)return {rowCount:0,rows:[]};row.status='unknown';return {rowCount:1,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bot_routes SET status='retiring'")){const [organizationId,botId,minutes]=args;let count=0;for(const r of tx.routes.values())if(r.organization_id===organizationId&&r.bot_id===botId&&r.status==='active'){r.status='retiring';r.expires_at=new Date(Date.now()+minutes*60_000);count++;}return {rowCount:count,rows:[]};}
   if(sql.startsWith("UPDATE crm_tenant.bot_routes SET status='active'")){const [organizationId,botId,routeId,revision,operationId]=args,row=tx.routes.get(routeId);if(!row||row.organization_id!==organizationId||row.bot_id!==botId||row.revision!==revision||row.operation_id!==operationId||row.status!=='pending')return {rowCount:0,rows:[]};Object.assign(row,{status:'active',expires_at:null});return {rowCount:1,rows:[]};}
   if(sql.startsWith('DELETE FROM crm_tenant.bot_routes')){const [organizationId,botId]=args;let count=0;for(const [id,r] of tx.routes)if(r.organization_id===organizationId&&r.bot_id===botId&&(sql.includes("status='retiring'")?r.status==='retiring'&&r.expires_at<=new Date():true)){tx.routes.delete(id);count++;}return {rowCount:count,rows:[]};}
   if(sql.startsWith('INSERT INTO crm_tenant.bot_routes')){const [routeId,organizationId,botId,revision,targetUrl,secretBox,secretHash,operationId]=args;if(tx.routes.has(routeId))throw Object.assign(Error('unique'),{code:'23505'});const row={route_id:routeId,organization_id:organizationId,bot_id:botId,revision,target_url:targetUrl,secret_box:JSON.parse(secretBox),secret_hash:secretHash,status:'pending',operation_id:operationId,expires_at:null,created_at:new Date()};tx.routes.set(routeId,row);return {rowCount:1,rows:[]};}
   if(sql.startsWith('UPDATE crm_tenant.organizations SET payload=$2::jsonb')){const [organizationId,payload]=args,row=tx.organizations.get(organizationId);if(!row)return {rowCount:0,rows:[]};row.payload=JSON.parse(payload);row.revision++;return {rowCount:1,rows:[{payload:structuredClone(row.payload)}]};}
   if(sql.startsWith('INSERT INTO crm_tenant.bot_updates')){const [botId,updateId]=args,k=botId+':'+String(updateId);if(tx.updates.has(k))return {rowCount:0,rows:[]};tx.updates.add(k);return {rowCount:1,rows:[{bot_id:botId}]};}
   if(sql.startsWith('SELECT r.organization_id,r.bot_id,r.revision,r.secret_box')){const [organizationId,routeId]=args,r=tx.routes.get(routeId),bot=tx.bots.get(organizationId);if(!r||!bot||r.organization_id!==organizationId||!['active','pending','retiring'].includes(r.status)||(r.status==='retiring'&&r.expires_at<=new Date())||!['active','pending','unknown'].includes(bot.status)||(r.status==='pending'&&r.operation_id!==bot.operation_id))return {rowCount:0,rows:[]};return {rowCount:1,rows:[{organization_id:r.organization_id,bot_id:r.bot_id,revision:r.revision,secret_box:r.secret_box,secret_hash:r.secret_hash,status:r.status,expires_at:r.expires_at,operation_id:r.operation_id,bot_status:bot.status,bot_operation_id:bot.operation_id}]};}
   throw Error('unexpected_transaction_query: '+sql);
  },release(){if(tx){tx=null;unlock?.();unlock=null;}}};}
 };
}
function externalDouble(){
 const calls=[],webhooks=new Map();let failAfterSet=false;
 const external=async(url,payload={})=>{
  const match=url.match(/\/bot([0-9]{5,15}):([A-Za-z0-9_-]{20,128})\/(getMe|getWebhookInfo|setWebhook|deleteWebhook)$/);if(!match)throw Error('unexpected_telegram_url');
  const botId=match[1],method=match[3];calls.push({botId,method,payload:structuredClone(payload)});
  if(method==='getMe')return {ok:true,result:{id:Number(botId),is_bot:true}};
  if(method==='getWebhookInfo')return {ok:true,result:{url:webhooks.get(botId)?.url||''}};
  if(method==='setWebhook'){
   webhooks.set(botId,{url:payload.url,secret:payload.secret_token});if(failAfterSet){failAfterSet=false;throw Error('synthetic timeout with a sensitive value');}return {ok:true,result:true};
  }
  webhooks.delete(botId);return {ok:true,result:true};
 };
 return {external,calls,webhooks,failAfterSetOnce(){failAfterSet=true;}};
}
function registry(pool,wire,options={}){return createTenantBotRegistry({pool,key,external:wire.external,webhookBaseUrl:options.base||'https://crm.example.test'});}
async function connect(r,session,token=tokenA,options={}){return r.connectForToken(session,token,options);}
test('bot credentials are authenticated, tenant/bot/revision bound, and webhook secrets are route bound',()=>{
 const encrypted=box.seal(key,orgA,'123456',1,tokenA),route='r'.repeat(43),secret='s'.repeat(43),encryptedSecret=box.sealWebhookSecret(key,orgA,'123456',1,route,secret);
 assert(!JSON.stringify(encrypted).includes(tokenA));assert.equal(box.unseal(key,orgA,'123456',1,encrypted),tokenA);
 assert(!JSON.stringify(encryptedSecret).includes(secret));assert.equal(box.unsealWebhookSecret(key,orgA,'123456',1,route,encryptedSecret),secret);
 for(const args of [[key,orgB,'123456',1,encrypted],[key,orgA,'123457',1,encrypted],[key,orgA,'123456',2,encrypted],[crypto.randomBytes(32),orgA,'123456',1,encrypted],[key,orgA,'123456',1,{...encrypted,tag:Buffer.alloc(16).toString('base64')} ]])assert.throws(()=>box.unseal(...args),/bot_credentials_unavailable/);
 assert.throws(()=>box.unsealWebhookSecret(key,orgA,'123456',1,'x'.repeat(43),encryptedSecret),/bot_credentials_unavailable/);
 assert.throws(()=>box.keyFromEnv('00'.repeat(32)),/bot_encryption_key_required/);assert.deepEqual(box.keyFromEnv(key.toString('hex')),key);
});
test('only a manager can verify and connect a bot; token and webhook secret never leave the registry response',async()=>{
 const f=manager(orgA,'clinic_manager'),staff=manager(orgB,'clinic_staff','administrator'),pool=fakePool([f,staff]),wire=externalDouble(),r=registry(pool,wire);
 await r.ready();await assert.rejects(connect(r,staff.token,tokenB),/forbidden/);assert.equal(wire.calls.length,0);
 await assert.rejects(connect(r,f.token,'bad-token'),/invalid_bot/);assert.equal(wire.calls.length,0);
 const result=await connect(r,f.token,tokenA);assert.deepEqual(result,{connected:true,status:'active'});assert.deepEqual(await r.statusForToken(f.token),{connected:true,status:'active'});
 const remote=wire.webhooks.get('123456');assert.match(remote.url,/^https:\/\/crm\.example\.test\/api\/telegram\/webhook\/[A-Za-z0-9_-]{43}$/);assert.match(remote.secret,/^[A-Za-z0-9_-]{43}$/);
 const saved=pool.inspect(),bot=saved.bots.get(orgA),routes=[...saved.routes.values()];assert.equal(bot.status,'active');assert.equal(routes.length,1);assert.equal(routes[0].status,'active');assert.equal(box.unseal(key,orgA,'123456',bot.revision,bot.token_box),tokenA);assert.equal(box.unsealWebhookSecret(key,orgA,'123456',routes[0].revision,routes[0].route_id,routes[0].secret_box),remote.secret);
 assert(!JSON.stringify(saved).includes(tokenA));assert(!JSON.stringify(saved).includes(remote.secret));assert(!JSON.stringify(result).includes(tokenA));assert(!JSON.stringify(result).includes(remote.secret));assert(!pool.queries.some(([,args])=>args.some(value=>typeof value==='string'&&(value===tokenA||value===remote.secret))));
 await assert.rejects(connect(r,f.token,tokenA),/bot_already_connected/);assert.equal(wire.calls.filter(x=>x.method==='setWebhook').length,1);
});
test('signed webhook route maps to one server-side tenant and duplicate/replayed update IDs are idempotent',async()=>{
 const a=manager(orgA,'manager_a'),b=manager(orgB,'manager_b'),pool=fakePool([a,b]),wire=externalDouble(),r=registry(pool,wire);await r.ready();
 await connect(r,a.token,tokenA);await connect(r,b.token,tokenB);
 const data=pool.inspect(),routeA=[...data.routes.values()].find(x=>x.organization_id===orgA),routeB=[...data.routes.values()].find(x=>x.organization_id===orgB),secretA=wire.webhooks.get('123456').secret;
 let processedA=0,processedB=0;const update={update_id:101,organizationId:orgB,message:{message_id:101,chat:{id:42,type:'private'},text:'synthetic message'}};
 const applyA=(state,event)=>{processedA++;state.updates.push(event.update_id);state.conversations['42']={id:'42',text:event.message.text};return {status:200,data:{ok:true}};};
 const applyB=(state,event)=>{processedB++;state.updates.push(event.update_id);return {status:200,data:{ok:true}};};
 assert.deepEqual(await r.processWebhook(routeA.route_id,secretA,update,applyA),{status:200,data:{ok:true}});
 assert.deepEqual(await r.processWebhook(routeA.route_id,secretA,update,applyA),{status:200,data:{ok:true}});assert.equal(processedA,1);assert.equal(processedB,0);
 assert.deepEqual(pool.inspect().organizations.get(orgA).payload.updates,[101]);assert.deepEqual(pool.inspect().organizations.get(orgB).payload.updates,[]);assert.equal(pool.inspect().updates.size,1);
 await assert.rejects(r.processWebhook(routeA.route_id,'wrong-secret',update,applyA),/invalid_webhook/);await assert.rejects(r.processWebhook('z'.repeat(43),secretA,update,applyA),/invalid_webhook/);
 const updateB={update_id:101,organizationId:orgA,message:{message_id:101,chat:{id:99,type:'private'},text:'another tenant'}};assert.deepEqual(await r.processWebhook(routeB.route_id,wire.webhooks.get('654321').secret,updateB,applyB),{status:200,data:{ok:true}});assert.equal(processedB,1);
 assert.deepEqual(pool.inspect().organizations.get(orgA).payload.updates,[101]);assert.deepEqual(pool.inspect().organizations.get(orgB).payload.updates,[101]);
});
test('bot token and webhook-secret rotation keeps a short old-route grace period, then disables safely',async()=>{
 const a=manager(orgA,'manager_a'),b=manager(orgB,'manager_b'),pool=fakePool([a,b]),wire=externalDouble(),r=registry(pool,wire);await r.ready();await connect(r,a.token,tokenA);
 const before=pool.inspect(),oldRoute=[...before.routes.values()].find(x=>x.organization_id===orgA),oldSecret=wire.webhooks.get('123456').secret;
 const first={update_id:400,message:{message_id:400,chat:{id:42,type:'private'},text:'first'}};let processed=0;const apply=(state,event)=>{processed++;state.updates.push(event.update_id);return {status:200,data:{ok:true}};};
 await r.processWebhook(oldRoute.route_id,oldSecret,first,apply);
 assert.deepEqual(await r.rotateForToken(a.token,rotatedTokenA),{connected:true,status:'active'});
 const current=pool.inspect(),routes=[...current.routes.values()].filter(x=>x.organization_id===orgA),active=routes.find(x=>x.status==='active'),retiring=routes.find(x=>x.status==='retiring');assert(active&&retiring);assert.notEqual(active.route_id,oldRoute.route_id);assert.notEqual(wire.webhooks.get('123456').secret,oldSecret);
 await r.processWebhook(oldRoute.route_id,oldSecret,first,apply);assert.equal(processed,1,'old-route replay is deduplicated by bot/update ID');
 const next={update_id:401,message:{message_id:401,chat:{id:42,type:'private'},text:'second'}};await r.processWebhook(active.route_id,wire.webhooks.get('123456').secret,next,apply);assert.equal(processed,2);
 assert.deepEqual(await r.disconnectForToken(a.token),{connected:false,status:'disabled'});assert.deepEqual(await r.statusForToken(a.token),{connected:false,status:'disabled'});
 const disabled=pool.inspect();assert.equal(disabled.bots.get(orgA).token_box,null);assert.equal(disabled.routes.size,0);assert.equal(disabled.ownership.get('123456'),orgA);assert.equal(disabled.updates.size,2);assert.equal(wire.webhooks.has('123456'),false);
 await assert.rejects(r.processWebhook(active.route_id,wire.webhooks.get('123456')?.secret||'old-secret',next,apply),/invalid_webhook/);
 await assert.rejects(connect(r,b.token,tokenA),/bot_already_connected/);
});
test('ambiguous webhook setup stays routable but blocked until idempotent reconciliation',async()=>{
 const a=manager(orgA,'manager_a'),pool=fakePool([a]),wire=externalDouble(),r=registry(pool,wire);await r.ready();wire.failAfterSetOnce();
 await assert.rejects(connect(r,a.token,tokenA),/webhook_result_unknown/);assert.deepEqual(await r.statusForToken(a.token),{connected:false,status:'unknown'});
 const remote=wire.webhooks.get('123456'),route=[...pool.inspect().routes.values()][0];assert(remote&&route.status==='pending');
 const update={update_id:808,message:{message_id:808,chat:{id:808,type:'private'},text:'pending'}};let count=0;
 await r.processWebhook(route.route_id,remote.secret,update,(state,event)=>{count++;state.updates.push(event.update_id);return {status:200,data:{ok:true}};});assert.equal(count,1);
 assert.deepEqual(await r.reconcileForToken(a.token),{connected:true,status:'active'});assert.deepEqual(await r.statusForToken(a.token),{connected:true,status:'active'});assert.equal(wire.calls.filter(x=>x.method==='setWebhook').length,2);
});
test('an existing unrelated webhook is never replaced without explicit confirmation',async()=>{
 const a=manager(orgA,'manager_a'),pool=fakePool([a]),wire=externalDouble(),r=registry(pool,wire);wire.webhooks.set('123456',{url:'https://other.example/hook',secret:'unavailable'});await r.ready();
 await assert.rejects(connect(r,a.token,tokenA),/webhook_already_configured/);assert.equal(wire.calls.filter(x=>x.method==='setWebhook').length,0);
 assert.deepEqual(await connect(r,a.token,tokenA,{replaceExistingWebhook:true}),{connected:true,status:'active'});assert.notEqual(wire.webhooks.get('123456').url,'https://other.example/hook');
});
