// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpGateway = require('../../application/core/McpGateway.js');
const McpHttpClient = require('../output/mcpClient/McpHttpClient.js');
const McpHttpClientSse = require('../output/mcpClient/McpHttpSseClient.js');
const McpWebSocketClient = require('../output/mcpClient/McpWebSocketClient.js');
const McpStdioClient               = require('../output/mcpClient/McpStdioClient.js');
const McpWebSocketReverseClient    = require('../output/mcpClient/McpWebSocketReverseClient.js');
const ConnectionService = require('../../application/core/ConnectionService.js');
const McpRepository = require('../output/repository/mcp/McpRepository.js');
const OverrideTools = require('../../application/helper/OverrideTools.js');
const Helpers = require('@beesionllc/commons').Helpers;
const GatewayFactory = require('./GatewayFactory.js');
const McpConnectionsConfigParser = require('./McpConnectionsConfigParser.js');
const SessionService             = require('../../application/core/SessionService.js');
const AccessPolicyBuilder        = require('./AccessPolicyBuilder.js');

/**
 * McpGatewayBuilder
 *
 * Identical to the original. The only change: the connection repository
 * is resolved via GatewayFactory (defaults to MongoDbDocumentRepository,
 * same as the original MongoDbRepository).
 *
 * @param {object} [opts]
 * @param {GatewayFactory}        [opts.factory]               - Shared factory from AiGatewayBuilder.
 */
module.exports = class McpGatewayBuilder {

    /**
     * @param {object} [opts.accessPolicy] - AccessPolicy for tool calls; default: built from the
     *   factory (authorization repository + seed + auth.adapter). `false` = no RBAC (explicit).
     */
    async build({ factory, config, accessPolicy } = {}) {
        const gf = factory ?? new GatewayFactory({
            config: config ?? {},
            helpers: Helpers,
            mcpConnectionsConfigParser: new McpConnectionsConfigParser()
        });

        const connectionRepository = gf.buildDocument();
        const connectionService = new ConnectionService(connectionRepository, Helpers, { cacheMs: gf.accessCacheMs });
        const mcpRepository = gf.buildMcpRepository();
        const overrideTools           = new OverrideTools();
        const authenticationService   = gf.buildAuthentication();
        const activeSessionRepository = gf.buildActiveSessionRepository();
        const sessionService          = new SessionService(activeSessionRepository);
        const mcpGateway = new McpGateway(connectionService, mcpRepository, overrideTools, authenticationService, activeSessionRepository);
        mcpGateway.setAccessPolicy(await AccessPolicyBuilder.resolve(gf, accessPolicy, 'McpGateway'));

        mcpGateway.addTransport('http',              (config, metadata = {}) => new McpHttpClient(config));
        mcpGateway.addTransport('httpsse',           (config, metadata = {}) => new McpHttpClientSse(config));
        mcpGateway.addTransport('websocket',         (config, metadata = {}) => new McpWebSocketClient(config));
        mcpGateway.addTransport('stdio',             (config, metadata = {}) => new McpStdioClient(config));
        // websocket-reverse — sessionId travels in metadata
        mcpGateway.addTransport('websocket-reverse', (config, metadata = {}) =>
            new McpWebSocketReverseClient({ sessionService, metadata, timeout: config?.timeout }));

        // ── MCP connections ───────────────────────────────────────────────────────
        for (const conn of gf.buildMcpConnections()) {
            await mcpGateway.bootConnection(conn);
        }

        return mcpGateway;
    }
};