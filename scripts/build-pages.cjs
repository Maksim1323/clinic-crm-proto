'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ASSETS, FILES, WEB, check, listFiles } = require('./check-cloudflare-pages.cjs');

function normalizeApiOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) throw Error('CRM_API_BASE_URL_required');
  const raw = value.trim();
  let url;
  try { url = new URL(raw); } catch (_) { throw Error('invalid_CRM_API_BASE_URL'); }
  if (raw.includes('*') || url.protocol !== 'https:' || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash
      || (raw !== url.origin && raw !== `${url.origin}/`)) {
    throw Error('invalid_CRM_API_BASE_URL');
  }
  return url.origin;
}

function configForApiOrigin(source, apiOrigin) {
  const pattern = /^([ \t]*const apiBaseUrl = )'([^'\\\r\n]*)';$/gm;
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1 || matches[0][2] !== '') throw Error('invalid_frontend_api_config');
  return source.replace(pattern, (_match, prefix) => `${prefix}'${apiOrigin}';`);
}

function headersForApiOrigin(source, apiOrigin) {
  const match = source.match(/^(\s{2}Content-Security-Policy:\s*)([^\r\n]+)$/mi);
  if (!match) throw Error('frontend_csp_missing');
  const directives = match[2].split(';').map(item => item.trim());
  const index = directives.findIndex(item => item.startsWith('connect-src '));
  if (index < 0) throw Error('frontend_csp_connect_src_missing');
  const sources = directives[index].split(/\s+/).slice(1);
  if (sources.length !== 1 || sources[0] !== "'self'") throw Error('frontend_csp_connect_src_not_locked_down');
  directives[index] = `connect-src 'self' ${apiOrigin}`;
  const policy = directives.join('; ');
  return source.replace(match[0], `${match[1]}${policy}`);
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function build({ apiBaseUrl, outputDirectory = path.join(WEB, 'dist') } = {}) {
  const apiOrigin = normalizeApiOrigin(apiBaseUrl);
  check();

  const output = path.resolve(outputDirectory);
  if (output === WEB || isInside(output, WEB)) throw Error('pages_output_must_not_contain_source');
  const stat = fs.existsSync(output) ? fs.lstatSync(output) : null;
  if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) throw Error('pages_output_not_directory');
  if (stat) {
    const existing = listFiles(output).sort();
    const unexpected = existing.filter(file => !FILES.includes(file));
    if (unexpected.length) throw Error(`pages_output_contains_unmanaged_files: ${unexpected.join(', ')}`);
  } else {
    fs.mkdirSync(output, { recursive: true });
  }

  const configFile = path.join(WEB, 'js', 'config.js');
  const headersFile = path.join(WEB, '_headers');
  for (const relative of FILES) {
    const destination = path.join(output, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    let content = fs.readFileSync(path.join(WEB, relative));
    if (relative === 'js/config.js') content = Buffer.from(configForApiOrigin(content.toString('utf8'), apiOrigin));
    if (relative === '_headers') content = Buffer.from(headersForApiOrigin(content.toString('utf8'), apiOrigin));
    fs.writeFileSync(destination, content);
  }

  const builtFiles = listFiles(output).sort();
  if (builtFiles.length !== FILES.length || builtFiles.some((file, index) => file !== FILES.slice().sort()[index])) {
    throw Error('pages_build_output_not_exact');
  }
  return { apiOrigin, files: builtFiles.length, outputDirectory: output };
}

if (require.main === module) {
  try {
    const result = build({ apiBaseUrl: process.env.CRM_API_BASE_URL });
    console.log(`Cloudflare Pages artifact created with ${result.files} allow-listed files; API origin configured.`);
  } catch (error) {
    console.error(`Cloudflare Pages build stopped: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { normalizeApiOrigin, configForApiOrigin, headersForApiOrigin, build };
