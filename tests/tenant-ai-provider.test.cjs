'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const provider=require('../src/workflow/tenant-ai-provider');

const ORG_A='org_'+'a'.repeat(32),ORG_B='org_'+'b'.repeat(32),key=Buffer.alloc(32,0x5a);
function settings(overrides={}){
 return {version:1,provider:'gemini',apiKey:'synthetic-secret-key',model:'gemini-2.5-flash',baseUrl:'https://api.openai.com/v1',scope:'GIGACHAT_API_PERS',updatedAt:'2026-12-09T00:00:00.000Z',updatedBy:'manager',...overrides};
}
test('tenant AI provider settings are authenticated-encrypted and bound to one organization',()=>{
 const value=settings(),box=provider.seal(key,ORG_A,value);
 assert.deepEqual(provider.open(key,ORG_A,box),value);
 assert(!JSON.stringify(box).includes(value.apiKey));
 assert.throws(()=>provider.open(key,ORG_B,box),/tenant_ai_credentials_unavailable/);
 assert.throws(()=>provider.open(Buffer.alloc(32,0x6b),ORG_A,box),/tenant_ai_credentials_unavailable/);
 const tampered={...box,data:Buffer.from('tampered').toString('base64url')};
 assert.throws(()=>provider.open(key,ORG_A,tampered),/tenant_ai_credentials_unavailable/);
});
test('provider updates preserve an existing secret only for the same provider and expose no key',()=>{
 const first=provider.merge(null,{provider:'gemini',apiKey:'  first-key  ',model:'gemini-2.5-flash'},'Clinic manager');
 assert.equal(first.apiKey,'first-key');
 const next=provider.merge(first,{provider:'gemini',apiKey:'',model:'gemini-2.5-pro'},'Clinic manager');
 assert.equal(next.apiKey,'first-key');assert.equal(next.version,2);
 assert.throws(()=>provider.merge(next,{provider:'openai',apiKey:'',model:'gpt-4o-mini',baseUrl:'https://api.openai.com/v1'},'Clinic manager'),/tenant_ai_api_key_required/);
 const view=provider.publicView(next);assert.equal(view.apiKeyConfigured,true);assert(!Object.hasOwn(view,'apiKey'));assert(!JSON.stringify(view).includes('first-key'));
});
test('OpenAI-compatible endpoint must be HTTPS and use a syntactically public hostname',()=>{
 for(const baseUrl of ['http://api.example.com/v1','https://localhost/v1','https://127.0.0.1/v1','https://service.local/v1','https://service.internal/v1','https://api.example.com/v1?key=secret','https://user:pass@api.example.com/v1']){
  assert.throws(()=>provider.merge(null,{provider:'openai',apiKey:'synthetic-key',model:'gpt-4o-mini',baseUrl},'manager'),/tenant_ai_settings_invalid/);
 }
 const valid=provider.merge(null,{provider:'openai',apiKey:'synthetic-key',model:'gpt-4o-mini',baseUrl:'https://api.example.com/v1'},'manager');
 assert.equal(valid.baseUrl,'https://api.example.com/v1');
});
test('provider configuration is strict about model, scope, secret shape, and tenant identity',()=>{
 assert.throws(()=>provider.merge(null,{provider:'gemini',apiKey:'key',model:'gemini/unsafe'},'manager'),/tenant_ai_settings_invalid/);
 assert.throws(()=>provider.merge(null,{provider:'gigachat',apiKey:'key',model:'GigaChat',scope:'UNKNOWN'},'manager'),/tenant_ai_settings_invalid/);
 assert.throws(()=>provider.seal(key,'not-a-tenant',settings()),/invalid_tenant_ai_binding/);
 assert.throws(()=>provider.seal(Buffer.alloc(16),ORG_A,settings()),/tenant_ai_encryption_key_unavailable/);
});
