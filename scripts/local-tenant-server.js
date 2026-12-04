'use strict';
// Explicit opt-in, loopback only, synthetic data and bots only. This is NOT a
// Render entry point and intentionally cannot use a remote PostgreSQL database.
const {createLocalTenantRuntime}=require('../src/local-tenant-runtime');
let runtime;
async function main(){
 const raw=process.env.PORT||'0';if(!/^(?:0|[1-9]\d{0,4})$/.test(raw)||Number(raw)>65535)throw Error('invalid_port');
 runtime=createLocalTenantRuntime({databaseUrl:process.env.DATABASE_URL,env:process.env});
 const address=await runtime.start(Number(raw));console.log('Локальный синтетический стенд: http://127.0.0.1:'+address.port);
 let stopping=false;for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{if(stopping)return;stopping=true;try{await runtime.close();process.exitCode=0;}catch(_){process.exitCode=1;}});
}
main().catch(async()=>{console.error('Локальный синтетический стенд не запущен: проверьте его ограниченные настройки и тестовую базу.');if(runtime)await runtime.close().catch(()=>{});process.exitCode=1;});
