'use strict';

// Configuration is read only from the environment; do not put secrets in Git.
function boundedInteger(value,min,max,fallback){
  if(!/^(?:0|[1-9][0-9]*)$/.test(String(value||'')))return fallback;
  const parsed=Number(value);return Number.isSafeInteger(parsed)&&parsed>=min&&parsed<=max?parsed:fallback;
}
function readCorsAllowedOrigins(value) {
  const raw = String(value || '').trim();
  if (!raw) return [];
  const entries = raw.split(',').map(entry => entry.trim());
  if (entries.some(entry => !entry)) throw Error('invalid_crm_cors_allowed_origins');
  const origins = entries.map(entry => {
    let url;
    try { url = new URL(entry); } catch (_) { throw Error('invalid_crm_cors_allowed_origins'); }
    if (entry.includes('*') || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin !== entry) {
      throw Error('invalid_crm_cors_allowed_origins');
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

function readConfig(env, dataFile) {
  return {
    file: dataFile || env.DATA_FILE || '/tmp/clinic-crm-demo.json',
    corsAllowedOrigins: readCorsAllowedOrigins(env.CRM_CORS_ALLOWED_ORIGINS),
    databaseUrl: env.DATABASE_URL || '',
    storageMode: String(env.CRM_STORAGE_MODE || '').trim().toLowerCase(),
    tenantDatabaseName: typeof env.TENANT_DATABASE_NAME==='string'?env.TENANT_DATABASE_NAME:'',
    requireDatabase: !!env.RENDER,
    staffAccessMode: String(env.CRM_STAFF_ACCESS_MODE || 'legacy').trim().toLowerCase(),
    staffPasswordMode: String(env.CRM_STAFF_PASSWORD_MODE || 'legacy-vault').trim().toLowerCase(),
    admin: env.ADMIN_TOKEN || '',
    telegramApiId: env.TELEGRAM_API_ID || '',
    telegramApiHash: env.TELEGRAM_API_HASH || '',
    telegramSession: env.TELEGRAM_SESSION || '',
    vkGroupId: env.VK_GROUP_ID || '',
    vkAccessToken: env.VK_COMMUNITY_ACCESS_TOKEN || '',
    vkCallbackSecret: env.VK_CALLBACK_SECRET || '',
    vkConfirmationToken: env.VK_CONFIRMATION_TOKEN || '',
    vkApiVersion: env.VK_API_VERSION || '5.199',
    whatsappAccessToken: env.WHATSAPP_ACCESS_TOKEN || '',
    whatsappPhoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    whatsappVerifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
    whatsappAppSecret: env.WHATSAPP_APP_SECRET || '',
    whatsappApiVersion: env.WHATSAPP_API_VERSION || 'v23.0',
    gmailAddress: env.GMAIL_ADDRESS || '',
    gmailClientId: env.GMAIL_CLIENT_ID || '',
    gmailClientSecret: env.GMAIL_CLIENT_SECRET || '',
    gmailRefreshToken: env.GMAIL_REFRESH_TOKEN || '',
    mailruAddress: env.MAILRU_ADDRESS || '',
    mailruAppPassword: env.MAILRU_APP_PASSWORD || '',
    channelPollIntervalMs: /^(?:[1-9][0-9]*)$/.test(env.CHANNEL_POLL_INTERVAL_MS || '') && Number(env.CHANNEL_POLL_INTERVAL_MS)>=15000 && Number(env.CHANNEL_POLL_INTERVAL_MS)<=300000 ? Number(env.CHANNEL_POLL_INTERVAL_MS) : 30000,
    aiProvider: (env.AI_PROVIDER || 'gemini').toLowerCase().trim(),
    aiTimeoutMs: /^(?:[1-9][0-9]*)$/.test(env.AI_TIMEOUT_MS || '') && Number(env.AI_TIMEOUT_MS) >= 10000 && Number(env.AI_TIMEOUT_MS) <= 120000 ? Number(env.AI_TIMEOUT_MS) : 60000,
    aiWorkerPoolEnabled: ['true','1'].includes(String(env.AI_WORKER_POOL_ENABLED||'').trim().toLowerCase()),
    aiWorkerConcurrency: boundedInteger(env.AI_WORKER_CONCURRENCY,1,8,2),
    gemini: env.GEMINI_API_KEY || '',
    geminiModel: env.GEMINI_MODEL || 'gemini-2.5-flash',
    gigachatKey: env.GIGACHAT_AUTH_KEY || '',
    gigachatScope: env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS',
    gigachatModel: env.GIGACHAT_MODEL || 'GigaChat',
    openaiKey: env.OPENAI_API_KEY || '',
    openaiModel: env.OPENAI_MODEL || '',
    openaiBaseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    // Patient auto-reply is a fixed code policy, not an environment toggle.
    autoEnabled: true
  };
}
module.exports = { readConfig, readCorsAllowedOrigins };
