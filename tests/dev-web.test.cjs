'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createDevWebServer, validateApiTarget } = require('../scripts/dev-web.cjs');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}
function close(server) {
  return new Promise(resolve => server.close(resolve));
}

test('local Frontend server serves static assets and proxies only same-origin API paths to loopback', async t => {
  const api = http.createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listen(api);
  const apiTarget = `http://127.0.0.1:${api.address().port}`;
  const web = createDevWebServer({ apiTarget });
  await listen(web);
  t.after(async () => { await close(web); await close(api); });

  const origin = `http://127.0.0.1:${web.address().port}`;
  const page = await fetch(origin + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await page.text(), /<html/i);

  const result = await fetch(origin + '/api/ping');
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { path: '/api/ping' });
  assert.equal((await fetch(origin + '/unknown-file.js')).status, 404);
  assert.equal((await fetch(origin + '/not-api')).status, 404);
});

test('local API proxy rejects non-loopback or non-HTTP destinations', () => {
  assert.equal(validateApiTarget('http://localhost:10000').origin, 'http://localhost:10000');
  for (const target of ['https://127.0.0.1:10000', 'http://example.test', 'http://127.0.0.1:10000/path', 'http://user:pass@127.0.0.1:10000']) {
    assert.throws(() => validateApiTarget(target), /local_api_target/);
  }
});
