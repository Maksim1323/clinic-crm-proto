'use strict';

// This is the only deployable Frontend file list. Keep API, workspace metadata,
// operator scripts, certificates, and tests out of the Cloudflare artifact.
const ASSETS = Object.freeze([
  'index.html',
  'css/app.css',
  'images/ai-message.png',
  'js/config.js',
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
const FILES = Object.freeze([...ASSETS, '_headers']);

module.exports = { ASSETS, FILES };
