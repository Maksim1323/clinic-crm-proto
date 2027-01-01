'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../apps/api/src/app');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

test('Backend API does not serve Frontend or repository files', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-api-boundary-'));
  const server = createServer({ env: { NODE_ENV: 'test' }, dataFile: path.join(directory, 'state.json') });
  await server.ready;
  await listen(server);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const pathname of [
    '/', '/index.html', '/css/app.css', '/images/ai-message.png', '/js/config.js',
    '/apps/web/index.html', '/apps/api/src/app.js', '/package.json', '/.env'
  ]) {
    const response = await fetch(origin + pathname);
    assert.equal(response.status, 404, `API must not serve ${pathname}`);
  }
  assert.equal((await fetch(origin + '/health')).status, 200);
});
