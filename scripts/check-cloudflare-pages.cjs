'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const PAGES = path.join(ROOT, 'cloudflare-pages');
const DEPLOYMENT_CONFIG = 'js/config.js';
const ASSETS = Object.freeze([
  'index.html',
  'css/app.css',
  'images/ai-message.png',
  DEPLOYMENT_CONFIG,
  'js/app.js',
  'js/ui-state.js',
  'js/staff-xlsx.js',
  'js/telegram.js',
  'js/restricted-role-ui.js',
  'js/ai-settings-ui.js',
  'js/integration-settings-ui.js',
  'js/staff-assistant-ui.js',
  'js/external-schedule-ui.js',
  'js/ui-events.js'
]);
const EXPECTED = new Set([...ASSETS, '_headers']);

function listFiles(directory, prefix = '') {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory()
      ? listFiles(path.join(directory, entry.name), relative)
      : entry.isFile() ? [relative] : [];
  });
}

function normalizeDeploymentConfig(source) {
  const pattern = /^([ \t]*const apiBaseUrl = )'([^'\\\r\n]*)';$/gm;
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw Error('js/config.js must define one plain apiBaseUrl string.');
  return source.replace(pattern, "$1'<deployment-origin>';" );
}

function check() {
  const errors = [];
  const actual = new Set(listFiles(PAGES));
  for (const file of EXPECTED) if (!actual.has(file)) errors.push(`Missing Pages file: ${file}`);
  for (const file of actual) if (!EXPECTED.has(file)) errors.push(`Unexpected Pages file: ${file}`);

  for (const file of ASSETS) {
    if (file === DEPLOYMENT_CONFIG) continue;
    const source = path.join(ROOT, file);
    const packaged = path.join(PAGES, file);
    if (!fs.existsSync(source) || !fs.existsSync(packaged)) continue;
    if (!fs.readFileSync(source).equals(fs.readFileSync(packaged))) errors.push(`Pages copy is out of date: ${file}`);
  }

  let apiOrigin = '';
  const sourceConfigPath = path.join(ROOT, DEPLOYMENT_CONFIG);
  const packagedConfigPath = path.join(PAGES, DEPLOYMENT_CONFIG);
  if (fs.existsSync(sourceConfigPath) && fs.existsSync(packagedConfigPath)) {
    const sourceConfig = fs.readFileSync(sourceConfigPath, 'utf8');
    const packagedConfig = fs.readFileSync(packagedConfigPath, 'utf8');
    try {
      if (normalizeDeploymentConfig(sourceConfig) !== normalizeDeploymentConfig(packagedConfig)) {
        errors.push('Pages js/config.js logic differs from the local config; only apiBaseUrl may be deployment-specific.');
      } else {
        const window = {};
        vm.runInNewContext(packagedConfig, { window, URL }, { timeout: 100 });
        if (typeof window.CRM_CONFIG?.apiBaseUrl !== 'string') throw Error('apiBaseUrl must be a string.');
        if (window.CRM_CONFIG.apiBaseUrl) apiOrigin = new URL(window.crmApiUrl('/api/config-check')).origin;
      }
    } catch (error) {
      errors.push(`Invalid Pages js/config.js: ${error.message}`);
    }
  }

  if (fs.existsSync(path.join(PAGES, 'index.html'))) {
    const html = fs.readFileSync(path.join(PAGES, 'index.html'), 'utf8');
    for (const match of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)) {
      const reference = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) continue;
      let localPath;
      try { localPath = new URL(reference, 'https://pages-check.invalid/').pathname.slice(1); }
      catch (_) { errors.push(`Invalid local HTML reference: ${reference}`); continue; }
      if (!actual.has(localPath)) errors.push(`HTML references an unshipped file: ${reference}`);
    }
  }

  const headersPath = path.join(PAGES, '_headers');
  if (fs.existsSync(headersPath)) {
    const headers = fs.readFileSync(headersPath, 'utf8');
    const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/mi)?.[1] || '';
    if (!csp) errors.push('Cloudflare _headers must define Content-Security-Policy.');
    const connectDirective = csp.split(';').map(item => item.trim()).find(item => item.startsWith('connect-src '));
    const connectSources = connectDirective?.split(/\s+/).slice(1) || [];
    if (!connectSources.includes("'self'")) errors.push('CSP must keep same-origin API access for local development.');
    if (connectSources.some(source => source.includes('*') || source === 'https:' || source === 'http:')) errors.push('CSP connect-src must not use a wildcard or broad scheme source.');
    if (apiOrigin && !connectSources.includes(apiOrigin)) errors.push('CSP connect-src must include the exact origin from Pages js/config.js.');
    if (/Access-Control-Allow-Origin\s*:\s*\*/i.test(headers)) errors.push('Do not configure wildcard CORS in Pages headers.');
  }

  if (errors.length) throw Error(errors.join('\n'));
  return { assets: ASSETS.length, files: actual.size };
}

if (require.main === module) {
  try {
    const result = check();
    console.log(`Cloudflare Pages package OK: ${result.assets} static assets (deployment apiBaseUrl exempt from mirror comparison) and ${result.files - result.assets} Pages header file.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { ASSETS, check };
