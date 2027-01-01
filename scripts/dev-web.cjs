'use strict';

// Local-only Frontend server and same-origin API proxy. The Backend remains a
// separate process; production Cloudflare Pages uses build-pages.cjs instead.
const http = require('node:http');
const { serveFrontendAsset } = require('./web-assets.cjs');

const API_PATHS = new Set(['/health', '/ready', '/live', '/metrics']);

function validateApiTarget(raw = 'http://127.0.0.1:10000') {
  let target;
  try { target = new URL(raw); } catch (_) { throw Error('invalid_local_api_target'); }
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname.toLowerCase())
      || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw Error('local_api_target_must_be_loopback_http_origin');
  }
  return target;
}

function apiPath(pathname) {
  return pathname.startsWith('/api/') || API_PATHS.has(pathname);
}

function createDevWebServer({ apiTarget = 'http://127.0.0.1:10000' } = {}) {
  const target = validateApiTarget(apiTarget);
  return http.createServer((req, res) => {
    if (serveFrontendAsset(req, res)) return;
    let parsed;
    try { parsed = new URL(req.url, 'http://frontend-dev.invalid'); }
    catch (_) { parsed = null; }
    const pathname = parsed?.pathname || '';
    if (!apiPath(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : 'Not found');
      return;
    }

    const upstreamUrl = new URL(`${parsed.pathname}${parsed.search}`, target);
    const transport = http;
    const headers = { ...req.headers, host: target.host };
    const upstream = transport.request(upstreamUrl, { method: req.method, headers }, response => {
      res.writeHead(response.statusCode || 502, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'local_api_unavailable' }));
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
}

if (require.main === module) {
  try {
    const apiTarget = validateApiTarget(process.env.API_PROXY_TARGET || 'http://127.0.0.1:10000');
    const port = Number(process.env.WEB_PORT) || 4173;
    const host = process.env.WEB_HOST || '127.0.0.1';
    const server = createDevWebServer({ apiTarget: apiTarget.origin });
    server.listen(port, host, () => console.log(`Frontend dev server listening on ${host}:${port}; API proxy target is loopback.`));
  } catch (error) {
    console.error(`Frontend dev server stopped: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { API_PATHS, validateApiTarget, apiPath, createDevWebServer };
