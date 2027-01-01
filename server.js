'use strict';
// Compatibility entry point for existing deployments that run `node server.js`.
const {createServer} = require('./apps/api/src/app');
if (require.main === module) require('./apps/api/src/server');
module.exports = {createServer};
