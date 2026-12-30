'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const { createServer } = require('./telegram-user-test-support.cjs');

test('CSP enforces script-src without inline handlers; manual-card form payload stays text', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-xss-test-'));
  const key = 'setup-token-at-least-24-characters';
  const app = createServer({
    env: { ADMIN_TOKEN: key, AI_AUTO_REPLY: 'false' },
    dataFile: path.join(dir, 'state.json')
  });
  await app.ready;
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const root = 'http://127.0.0.1:' + app.address().port;
  assert.equal((await fetch(root + '/ident-amocrm-ai.html')).status, 404, 'legacy standalone prototype is not served as part of this CRM');
  const page = await fetch(root + '/');
  const policy = page.headers.get('content-security-policy');
  const scriptPolicy = policy.split(';').map(value => value.trim()).find(value => value.startsWith('script-src '));
  assert.equal(scriptPolicy, "script-src 'self'");
  assert.match(policy, /(?:^|;)\s*script-src-attr 'none'(?:;|$)/);
  assert.equal(page.headers.get('content-security-policy-report-only'), null);

  const html = await page.text();
  const parsed = new JSDOM(html).window.document;
  for (const element of parsed.querySelectorAll('*')) {
    for (const attribute of [...element.attributes]) {
      assert.doesNotMatch(attribute.name, /^on/i, `inline event attribute ${attribute.name} on ${element.tagName}`);
    }
  }
  const scriptTags = [...parsed.querySelectorAll('script')];
  assert(scriptTags.length > 0, 'the page loads its JavaScript bundles');
  assert(scriptTags.every(script => script.hasAttribute('src') && !script.textContent.trim()), 'no inline script blocks');
  const eventSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui-events.js'), 'utf8');
  const actionBlock = eventSource.match(/const actions=Object\.freeze\(\{([\s\S]*?)\n  \}\);/);
  assert(actionBlock, 'delegated action map exists');
  const registeredActions = new Set([...actionBlock[1].matchAll(/^\s*'([^']+)'\s*:/gm)].map(match => match[1]));
  for (const control of parsed.querySelectorAll('[data-action]')) {
    assert(registeredActions.has(control.dataset.action), `no delegated handler for data-action=${control.dataset.action}`);
  }
  const closeBlock = eventSource.match(/const closeActions=Object\.freeze\(\{([\s\S]*?)\n  \}\);/);
  assert(closeBlock, 'delegated backdrop-close map exists');
  const registeredCloseActions = new Set([...closeBlock[1].matchAll(/^\s*'([^']+)'\s*:/gm)].map(match => match[1]));
  for (const backdrop of parsed.querySelectorAll('[data-close-action]')) {
    assert(registeredCloseActions.has(backdrop.dataset.closeAction), `no backdrop handler for ${backdrop.dataset.closeAction}`);
  }
  assert.match(html, /<script\s+src="js\/ui-events\.js"/);
  const delegatedScript = await fetch(root + '/js/ui-events.js');
  assert.equal(delegatedScript.status, 200);

  for (const script of scriptTags) {
    const scriptUrl = new URL(script.getAttribute('src'), root + '/');
    assert.equal(scriptUrl.origin, new URL(root).origin, 'application scripts remain same-origin');
    const response = await fetch(scriptUrl);
    assert.equal(response.status, 200, `script is served: ${scriptUrl.pathname}`);
    const source = await response.text();
    assert.doesNotMatch(source, /\.(?:innerHTML|outerHTML)\s*=/, `HTML sink in ${scriptUrl.pathname}`);
    assert.doesNotMatch(source, /insertAdjacentHTML\s*\(|document\.write\s*\(/, `HTML parser sink in ${scriptUrl.pathname}`);
  }

  class Local extends ResourceLoader {
    fetch(url, options) {
      return url.startsWith(root + '/') ? super.fetch(url, options) : null;
    }
  }
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = await JSDOM.fromURL(root + '/', {
    resources: new Local(),
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.fetch = (url, options) => fetch(new URL(url, root), options);
    }
  });
  t.after(() => dom.window.close());
  const { window: w } = dom;
  const { document } = w;
  await new Promise(resolve => w.addEventListener('load', resolve));
  for (let i = 0; i < 100 && document.getElementById('bootstrap-key-wrap').style.display === 'none'; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }

  document.getElementById('tg-admin-token').value = key;
  document.getElementById('crm-login-name').value = 'Управляющий';
  document.getElementById('crm-login-username').value = 'manager';
  document.getElementById('crm-login-password').value = 'Strongpass123456';
  const actualLogin = w.tgLogin;
  let loginPromise;
  w.tgLogin = () => { loginPromise = actualLogin(); return loginPromise; };
  document.getElementById('crm-login-password').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert(loginPromise, 'Enter on the login password still submits the login form');
  await loginPromise;
  w.tgLogin = actualLogin;
  assert(w.crmUser?.id, 'login completes successfully through the delegated key action');

  let assignmentCalls = 0;
  const actualAssign = w.tgAssign;
  w.tgAssign = () => { assignmentCalls++; };
  document.getElementById('tg-assignee-user').dispatchEvent(new w.Event('change', { bubbles: true }));
  w.tgAssign = actualAssign;
  assert.equal(assignmentCalls, 1, 'delegated change action still reaches Telegram assignment');

  document.querySelector('[data-action="view"][data-view="kanban"]').click();
  assert(document.getElementById('view-kanban').classList.contains('active'), 'delegated view action changes the screen');
  document.querySelector('[data-action="view"][data-view="comms"]').click();

  const attack = '<img src=x onerror="window.pwned=1">Injected';
  const newPatient = document.querySelector('[data-action="open-patient"][data-mode="create"]');
  newPatient.click();
  assert(document.getElementById('patient-modal').classList.contains('open'), 'data-action opens the create form');
  document.querySelector('[data-action="close-patient-modal"]').click();
  assert(!document.getElementById('patient-modal').classList.contains('open'), 'data-action closes the create form');
  newPatient.click();
  document.getElementById('pf-name').value = attack;
  document.getElementById('pf-phone').value = '1234567890';
  document.getElementById('pf-channel').value = 'tg';
  document.getElementById('pf-note').value = attack;
  document.getElementById('patient-save-button').click();
  for (let i = 0; i < 200 && document.getElementById('patient-modal').classList.contains('open'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(document.querySelector('#inbox-list img, #history-feed img, #history-feed script'), null);
  assert.equal(document.querySelector('#inbox-list [onerror], #history-feed [onerror]'), null);
  assert.match(document.getElementById('inbox-list').textContent, /Injected/);
  assert.match(document.getElementById('history-feed').textContent, /Injected/);

  const keyboardNote = '<svg onload="window.pwned=3">Keyboard Note';
  const noteInput = document.getElementById('msg-input');
  noteInput.value = keyboardNote;
  noteInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  for (let i = 0; i < 200 && !document.getElementById('history-feed').textContent.includes('Keyboard Note'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.match(document.getElementById('history-feed').textContent, /Keyboard Note/);
  assert.equal(document.querySelector('#history-feed svg, #history-feed [onload]'), null);

  document.querySelector('[data-action="view"][data-view="kanban"]').click();
  assert.match(document.getElementById('kanban-board').textContent, /Injected/);
  assert.equal(document.querySelector('#kanban-board img, #kanban-board script, #kanban-board [onerror]'), null);

  const taskAttack = '<img src=x onerror="window.pwned=2">Task Injection';
  document.querySelector('[data-action="create-task"]').click();
  assert(document.getElementById('task-modal').classList.contains('open'), 'delegated create-task action opens the task form');
  document.getElementById('task-title').value = taskAttack;
  document.querySelector('[data-action="save-task"]').click();
  for (let i = 0; i < 200 && document.getElementById('task-modal').classList.contains('open'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  document.querySelector('[data-action="view"][data-view="tasks"]').click();
  assert.match(document.getElementById('tasks-list').textContent, /Task Injection/);
  assert.equal(document.querySelector('#tasks-list img, #tasks-list [onerror]'), null);
  assert.equal(w.pwned, undefined);
  assert.deepEqual(errors, []);
});
