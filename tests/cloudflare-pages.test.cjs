'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { readConfig } = require('../apps/api/src/config');
const { check, listFiles } = require('../scripts/check-cloudflare-pages.cjs');
const { build } = require('../scripts/build-pages.cjs');
const { createServer } = require('./telegram-user-test-support.cjs');

const ROOT = path.resolve(__dirname, '..');

test('Cloudflare Pages source is one allow-listed static Frontend with a same-origin local default', () => {
  const result = check();
  assert.equal(result.assets, 14);
  assert.equal(result.files, 15);
  const headers = fs.readFileSync(path.join(ROOT, 'apps', 'web', '_headers'), 'utf8');
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/i);
  assert.match(headers, /script-src 'self'/);
  assert.match(headers, /script-src-attr 'none'/);
  assert.match(headers, /connect-src 'self'/);
  assert.doesNotMatch(headers, /connect-src[^;]*\s(?:https?:|\*)/i);
});

test('Pages build injects only a validated public Backend origin into config and CSP', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-pages-build-'));
  const outputDirectory = path.join(directory, 'dist');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const result = build({ apiBaseUrl: 'https://api.example.test', outputDirectory });
  assert.equal(result.apiOrigin, 'https://api.example.test');
  assert.equal(result.files, 15);
  assert.equal(listFiles(outputDirectory).length, 15);

  const config = fs.readFileSync(path.join(outputDirectory, 'js', 'config.js'), 'utf8');
  const window = {};
  vm.runInNewContext(config, { window, URL });
  assert.equal(window.CRM_CONFIG.apiBaseUrl, 'https://api.example.test');
  assert.equal(window.crmApiUrl('/api/auth/status'), 'https://api.example.test/api/auth/status');

  const headers = fs.readFileSync(path.join(outputDirectory, '_headers'), 'utf8');
  const csp = headers.match(/^\s{2}Content-Security-Policy:\s*(.+)$/mi)?.[1] || '';
  assert.match(csp, /connect-src 'self' https:\/\/api\.example\.test(?:;|\s|$)/);
  assert.doesNotMatch(csp, /connect-src[^;]*\s(?:https?:|\*|https:|http:)(?:\s|;|$)/i);
  assert(!listFiles(outputDirectory).some(file => /(?:^|\/)(?:\.env|package\.json|.*\.pem)$/.test(file)));

  for (const apiBaseUrl of ['', 'http://api.example.test', 'https://api.example.test/api', 'https://*.example.test', 'https://user:pass@api.example.test']) {
    assert.throws(() => build({ apiBaseUrl, outputDirectory: path.join(directory, 'invalid-output') }), /CRM_API_BASE_URL|pages_output/);
  }
});

test('Frontend API URL uses same-origin by default and validates a configured HTTPS origin', () => {
  const source = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'js', 'config.js'), 'utf8');
  function load(base) {
    const code = source.replace("const apiBaseUrl = '';", `const apiBaseUrl = ${JSON.stringify(base)};`);
    assert.notEqual(code, source, 'test override replaces the default setting');
    const window = {};
    vm.runInNewContext(code, { window, URL });
    return window;
  }

  const local = {};
  vm.runInNewContext(source, { window: local, URL });
  assert.equal(local.crmApiUrl('/api/auth/status'), '/api/auth/status');
  assert.equal(local.crmApiUrl('/api/manage/finance?period=2026-12'), '/api/manage/finance?period=2026-12');
  assert.throws(() => local.crmApiUrl('/js/app.js'), /API path/);

  const remote = load('https://backend.example.invalid');
  assert.equal(remote.crmApiUrl('/api/auth/status'), 'https://backend.example.invalid/api/auth/status');
  assert.throws(() => load('http://backend.example.invalid').crmApiUrl('/api/auth/status'), /HTTPS Backend origin/);
  assert.throws(() => load('https://backend.example.invalid/api').crmApiUrl('/api/auth/status'), /no path/);
});

test('Backend CORS preflight is limited to exact configured origins and does not bypass bearer auth', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-pages-cors-'));
  const origin = 'https://frontend.example.test';
  const app = createServer({
    env: { CRM_CORS_ALLOWED_ORIGINS: origin },
    dataFile: path.join(dir, 'state.json')
  });
  await app.ready;
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.address().port}`;
  const preflightHeaders = {
    Origin: origin,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization,content-type'
  };

  const preflight = await fetch(`${base}/api/auth/login`, { method: 'OPTIONS', headers: preflightHeaders });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('vary'), 'Origin');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE, OPTIONS');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Authorization, Content-Type');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);

  const unauthorized = await fetch(`${base}/api/manual`, { headers: { Origin: origin } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), origin);

  const denied = await fetch(`${base}/api/auth/login`, {
    method: 'OPTIONS',
    headers: { ...preflightHeaders, Origin: 'https://unlisted.example.test' }
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);

  const deniedMethod = await fetch(`${base}/api/auth/login`, {
    method: 'OPTIONS',
    headers: { ...preflightHeaders, 'Access-Control-Request-Method': 'PATCH' }
  });
  assert.equal(deniedMethod.status, 403);
});

test('CORS configuration rejects wildcard, non-HTTPS, and non-origin values', () => {
  assert.deepEqual(readConfig({}).corsAllowedOrigins, []);
  assert.deepEqual(readConfig({ CRM_CORS_ALLOWED_ORIGINS: 'https://one.example.test,https://two.example.test' }).corsAllowedOrigins, [
    'https://one.example.test', 'https://two.example.test'
  ]);
  for (const value of ['*', 'https://*.example.test', 'http://frontend.example.test', 'https://frontend.example.test/path', 'https://user:pass@frontend.example.test']) {
    assert.throws(() => readConfig({ CRM_CORS_ALLOWED_ORIGINS: value }), /invalid_crm_cors_allowed_origins/);
  }
});
