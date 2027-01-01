'use strict';

// Local/test-only static hosting helpers. The API runtime never imports this
// module and does not read or serve files from apps/web.
const fs = require('node:fs');
const path = require('node:path');
const { WEB, parseSecurityHeaders } = require('./check-cloudflare-pages.cjs');

const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/css/app.css', ['css/app.css', 'text/css; charset=utf-8']],
  ['/images/ai-message.png', ['images/ai-message.png', 'image/png']],
  ['/js/config.js', ['js/config.js', 'text/javascript; charset=utf-8']],
  ['/js/app.js', ['js/app.js', 'text/javascript; charset=utf-8']],
  ['/js/ui-state.js', ['js/ui-state.js', 'text/javascript; charset=utf-8']],
  ['/js/staff-xlsx.js', ['js/staff-xlsx.js', 'text/javascript; charset=utf-8']],
  ['/js/telegram.js', ['js/telegram.js', 'text/javascript; charset=utf-8']],
  ['/js/restricted-role-ui.js', ['js/restricted-role-ui.js', 'text/javascript; charset=utf-8']],
  ['/js/ai-settings-ui.js', ['js/ai-settings-ui.js', 'text/javascript; charset=utf-8']],
  ['/js/integration-settings-ui.js', ['js/integration-settings-ui.js', 'text/javascript; charset=utf-8']],
  ['/js/staff-assistant-ui.js', ['js/staff-assistant-ui.js', 'text/javascript; charset=utf-8']],
  ['/js/external-schedule-ui.js', ['js/external-schedule-ui.js', 'text/javascript; charset=utf-8']],
  ['/js/ui-events.js', ['js/ui-events.js', 'text/javascript; charset=utf-8']]
]);

function securityHeaders() {
  return parseSecurityHeaders(fs.readFileSync(path.join(WEB, '_headers'), 'utf8'));
}

const STATIC_HEADERS = securityHeaders();
function serveFrontendAsset(req, res) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  let pathname;
  try { pathname = new URL(req.url, 'http://frontend-test.invalid').pathname; } catch (_) { return false; }
  const asset = STATIC_FILES.get(pathname);
  if (!asset) return false;
  const [relative, contentType] = asset;
  fs.readFile(path.join(WEB, relative), (error, content) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : 'Not found');
      return;
    }
    const headers = {
      ...STATIC_HEADERS,
      'content-type': contentType,
      'cache-control': 'no-cache'
    };
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : content);
  });
  return true;
}

module.exports = { WEB, STATIC_FILES, STATIC_HEADERS, serveFrontendAsset };
