// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AgentGateway      = require('../../application/core/AgentGateway.js');
const ConnectionService = require('../../application/core/ConnectionService.js');
const AgentHttpClient   = require('../output/agentClient/AgentHttpClient.js');
const AgentHttpsseClient = require('../output/agentClient/AgentHttpSseClient.js');
const AgentWebSocketClient = require('../output/agentClient/AgentWebSocketClient.js');
const AgentStdioClient  = require('../output/agentClient/AgentStdioClient.js');
const Helpers           = require('@beesionllc/commons').Helpers;
const GatewayFactory    = require('./GatewayFactory.js');
const AccessPolicyBuilder = require('./AccessPolicyBuilder.js');

/**
 * AgentGatewayBuilder — constructs a fully wired AgentGateway instance.
 *
 * @param {object} [opts]
 * @param {GatewayFactory} [opts.factory] - Shared factory from AiGatewayBuilder.
 */
module.exports = class AgentGatewayBuilder {

    /**
     * @param {object} [opts.accessPolicy] - AccessPolicy for skill requests; default: built from
     *   the factory. `false` = no RBAC (explicit).
     */
    async build({ factory, config, accessPolicy } = {}) {
        const gf = factory ?? new GatewayFactory(config);

        // Dedicated collections so A2A connections and registered Agent Cards
        // don't collide with each other or with McpGatewayBuilder's MCP
        // connections (all three used to resolve to the same 'document'
        // collection here, since buildDocument() ignored any distinguishing
        // key — see fix/ai-gateway-methods). Falls back to 'document' when a
        // config hasn't been updated with the new keys yet, so existing
        // deployments keep working unchanged until they opt in.
        const connectionRepository  = gf.buildDocument('agentConnection', 'document');
        const agentRepository       = gf.buildDocument('agentCard', 'document');
        const connectionService     = new ConnectionService(connectionRepository, Helpers, { cacheMs: gf.accessCacheMs });
        const authenticationService = gf.buildAuthentication();

        const agentGateway = new AgentGateway(connectionService, agentRepository, authenticationService);
        agentGateway.setAccessPolicy(await AccessPolicyBuilder.resolve(gf, accessPolicy, 'AgentGateway'));

        agentGateway.addTransport('http',      (config) => new AgentHttpClient(config));
        agentGateway.addTransport('httpsse',   (config) => new AgentHttpsseClient(config));
        agentGateway.addTransport('websocket', (config) => new AgentWebSocketClient(config));
        agentGateway.addTransport('stdio',     (config) => new AgentStdioClient(config));

        for (const conn of gf.buildAgentConnections()) {
            await agentGateway.addConnection(conn);
        }

        return agentGateway;
    }
};