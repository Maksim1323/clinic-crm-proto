'use strict';
const readline=require('node:readline/promises');
const {TelegramClient,Logger}=require('teleproto');
const {StringSession}=require('teleproto/sessions');

async function main(){
 const apiIdText=String(process.env.TELEGRAM_API_ID||''),apiHash=String(process.env.TELEGRAM_API_HASH||''),apiId=/^\d{1,10}$/.test(apiIdText)?Number(apiIdText):0;
 if(!process.stdin.isTTY||!process.stdout.isTTY){console.error('Запустите эту команду в локальном интерактивном терминале.');return 2;}
 if(!Number.isSafeInteger(apiId)||apiId<1||apiId>2147483647||! /^[a-f0-9]{32}$/i.test(apiHash)){console.error('Задайте TELEGRAM_API_ID и TELEGRAM_API_HASH в локальном окружении.');return 2;}
 const prompts=readline.createInterface({input:process.stdin,output:process.stdout,terminal:true});
 const client=new TelegramClient(new StringSession(''),apiId,apiHash,{connectionRetries:3,catchUp:false,baseLogger:new Logger('none'),deviceModel:'Clinic CRM session setup'});
 try{
  console.log('Код и пароль вводятся только в этом локальном терминале. Не публикуйте результат команды.');
  await client.start({
   phoneNumber:()=>prompts.question('Номер выделенного Telegram-аккаунта: '),
   phoneCode:(isApp,info)=>prompts.question(`Код входа (${info?.type|| (isApp?'Telegram':'SMS')}): `),
   password:hint=>prompts.question(`Пароль двухэтапной проверки${hint?` (${hint})`:''}: `),
   emailAddress:()=>prompts.question('Email, если Telegram запросил подтверждение: '),
   emailVerification:info=>prompts.question(`Код из email${info?.emailPattern?` (${info.emailPattern})`:''}: `),
   onError:()=>true
  });
  const account=await client.getMe();if(!account||account.bot!==false)throw Error('user_account_required');
  const session=client.session.save();if(typeof session!=='string'||!session.startsWith('1'))throw Error('session_not_saved');
  console.log('\nГотово. Скопируйте session string ниже в CRM → «Интеграции», в поле Telegram MTProto:');
  console.log(session);
  console.log('\nВ той же форме управляющий вводит API ID и API hash. Не добавляйте значения в Git или Render и не отправляйте их в чат.');
  return 0;
 }catch(_){console.error('\nНе удалось создать сессию. Проверьте API ID/hash, код и пароль двухэтапной проверки; секреты не выводились.');return 1;}
 finally{prompts.close();try{await client.destroy();}catch(_){}}
}
main().then(code=>{process.exitCode=code;}).catch(()=>{console.error('Не удалось завершить авторизацию Telegram.');process.exitCode=1;});
