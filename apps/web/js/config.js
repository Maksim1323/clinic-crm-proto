'use strict';

(() => {
  // Leave empty for the existing same-origin local development server.
  // Before a separate static deployment, set only the exact HTTPS origin of
  // the Backend API. Never put tokens, passwords, or other secrets here.
  const apiBaseUrl = '';

  function crmApiUrl(path) {
    if (typeof path !== 'string' || !path.startsWith('/api/')) {
      throw new TypeError('API path must start with /api/.');
    }
    if (!apiBaseUrl.trim()) return path;

    const configured = apiBaseUrl.trim();
    let base;
    try {
      base = new URL(configured);
    } catch (_) {
      throw new TypeError('Set a valid HTTPS Backend origin in js/config.js.');
    }
    if (configured.includes('*') || configured.includes('?') || configured.includes('#') || base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
      throw new TypeError('Set only the HTTPS Backend origin in js/config.js (no path, query, or fragment).');
    }
    return new URL(path, base.origin).toString();
  }

  window.CRM_CONFIG = Object.freeze({ apiBaseUrl });
  window.crmApiUrl = crmApiUrl;
})();
