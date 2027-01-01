'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ASSETS, FILES } = require('./pages-assets.cjs');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'apps', 'web');
const DEPLOYMENT_CONFIG = 'js/config.js';
const EXPECTED = new Set(FILES);

function listFiles(directory, prefix = '', files = []) {
  if (!fs.existsSync(directory)) return files;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (!prefix && entry.isDirectory() && entry.name === 'dist') continue;
    if (entry.isSymbolicLink()) throw Error(`Symbolic link is not a Pages asset: ${relative}`);
    if (entry.isDirectory()) listFiles(path.join(directory, entry.name), relative, files);
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

function parseSecurityHeaders(source) {
  const headers = {};
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s{2}([A-Za-z0-9-]+):\s*(.*?)\s*$/);
    if (match) headers[match[1].toLowerCase()] = match[2];
  }
  return headers;
}

function check() {
  const errors = [];
  const actualFiles = listFiles(WEB).sort();
  const actual = new Set(actualFiles);
  for (const file of FILES) if (!actual.has(file)) errors.push(`Missing Frontend source asset: ${file}`);
  for (const file of actualFiles) if (!EXPECTED.has(file)) errors.push(`Unexpected file inside the deployable Frontend: ${file}`);

  const configPath = path.join(WEB, DEPLOYMENT_CONFIG);
  const configSource = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const configPattern = /^([ \t]*const apiBaseUrl = )'([^'\\\r\n]*)';$/gm;
  const configMatches = [...configSource.matchAll(configPattern)];
  if (configMatches.length !== 1 || configMatches[0][2] !== '') {
    errors.push('Frontend source js/config.js must contain one empty apiBaseUrl; Pages build injects the deployment origin.');
  } else {
    try {
      const window = {};
      vm.runInNewContext(configSource, { window, URL }, { timeout: 100 });
      if (window.CRM_CONFIG?.apiBaseUrl !== '' || typeof window.crmApiUrl !== 'function') {
        errors.push('Frontend source config must default to same-origin API requests.');
      } else if (window.crmApiUrl('/api/config-check') !== '/api/config-check') {
        errors.push('Frontend source config changed its same-origin API behavior.');
      }
    } catch (error) {
      errors.push(`Invalid Frontend js/config.js: ${error.message}`);
    }
  }

  const htmlPath = path.join(WEB, 'index.html');
  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, 'utf8');
    for (const match of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) {
      const reference = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) continue;
      let localPath;
      try { localPath = new URL(reference, 'https://pages-check.invalid/').pathname.slice(1); }
      catch (_) { errors.push(`Invalid local HTML reference: ${reference}`); continue; }
      if (!actual.has(localPath)) errors.push(`HTML references a file outside the Frontend package: ${reference}`);
    }
  }

  const headersPath = path.join(WEB, '_headers');
  const headersText = fs.existsSync(headersPath) ? fs.readFileSync(headersPath, 'utf8') : '';
  const headers = parseSecurityHeaders(headersText);
  const csp = headers['content-security-policy'] || '';
  if (!csp) errors.push('Cloudflare _headers must define Content-Security-Policy.');
  for (const required of ["default-src 'self'", "script-src 'self'", "script-src-attr 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'"]) {
    if (!csp.split(';').map(item => item.trim()).includes(required)) errors.push(`Frontend CSP is missing ${required}.`);
  }
  const connect = csp.split(';').map(item => item.trim()).find(item => item.startsWith('connect-src '));
  const connectSources = connect?.split(/\s+/).slice(1) || [];
  if (connectSources.length !== 1 || connectSources[0] !== "'self'") {
    errors.push("Source CSP must keep connect-src limited to 'self'; build adds only the configured exact Backend origin.");
  }
  if (csp.split(';').map(item => item.trim()).some(item => /(?:^|\s)(?:https?:|\*|data:|blob:)(?:\s|$)/.test(item) && !item.startsWith('style-src ') && !item.startsWith('font-src ') && !item.startsWith('img-src '))) {
    errors.push('Frontend CSP contains an overly broad source.');
  }
  if (/Access-Control-Allow-Origin\s*:\s*\*/i.test(headersText)) errors.push('Do not configure wildcard CORS in Pages headers.');
  for (const required of ['x-content-type-options', 'referrer-policy', 'permissions-policy']) {
    if (!headers[required]) errors.push(`Cloudflare _headers must define ${required}.`);
  }

  if (errors.length) throw Error(errors.join('\n'));
  return { assets: ASSETS.length, files: actualFiles.length };
}

if (require.main === module) {
  try {
    const result = check();
    console.log(`Cloudflare Pages source OK: ${result.assets} allow-listed assets, ${result.files - result.assets} security header file; Backend origin is injected at build time.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { ASSETS, FILES, WEB, listFiles, parseSecurityHeaders, check };
