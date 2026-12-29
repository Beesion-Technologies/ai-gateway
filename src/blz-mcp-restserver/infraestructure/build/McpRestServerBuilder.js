// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpRestServer = require('../../application/McpRestServer.js');
const McpRestServerFactory = require('./McpRestServerFactory.js');
const AuthoResolver = require('../../application/helper/AuthResolver.js');
const Helpers = require('@beesionllc/commons').Helpers;
module.exports = class McpRestServerBuilder {

  /**
   * @param {object} [opts={}]
   * @param {string} [opts.prefix]   - Collection/key prefix  (default: 'McpRestServer')
   * @param {number} [opts.timeout]  - Request timeout in ms  (default: 120000)
   * @param {object} [opts.config]   - Gateway config with persistence.connections
   * @param {McpRestServerFactory} [opts.factory] - Pre-built factory (takes precedence)
   */
  async build({ config, factory } = {}) {
    const gf = factory ?? new McpRestServerFactory({ config });
    gf.buildLogging?.();
    const serviceRepository = gf.buildServiceRepository();
    const toolRepository = gf.buildToolRepository();
    const promptRepository = gf.buildPromptRepository();
    const resourceRepository = gf.buildResourceRepository();
    const sessionRepository = gf.buildSession();
    const telemetry = await gf.buildTelemetry();
    const mcRestServer = new McpRestServer({
      serviceRepository,
      toolRepository,
      promptRepository,
      resourceRepository,
      sessionRepository,
      authResolver: new AuthoResolver(),
      authenticationService: gf.buildAuthentication(),
      trustedCallerUsernames: gf.buildTrustedCallerUsernames(),
      helpers: Helpers,
      timeout: config?.server?.timeout ?? 120000,
      telemetry,
    });
    // ── Transports ────────────────────────────────────────────────────────
    await gf.startTransports(mcRestServer);
    return mcRestServer;
  }
};