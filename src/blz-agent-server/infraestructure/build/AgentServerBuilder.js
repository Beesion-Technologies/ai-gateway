// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentServer = require('../../application/AgentServer.js');
const AgentExecutionBuilder = require('./AgentExecutionBuilder.js');
const AgentServerFactory = require('./AgentServerFactory.js');

module.exports = class AgentServerBuilder {

    /**
     * @param {object} opts
     * @param {object} [opts.config]
     * @param {object} [opts.factory]
     * @param {object} [opts.executionService] - Pre-built execution service (e.g. wrapping
     *                                            an in-process AiGateway) — skips building a
     *                                            networked GatewayClient when the caller already
     *                                            has one, avoiding a redundant loopback round-trip.
     */
    async build({ config, factory, executionService } = {}) {
        const gf = factory ?? new AgentServerFactory({ config });
        gf.buildLogging?.();
        executionService = executionService ?? await gf.buildExecutionService();
        const agentRepository = gf.buildAgentRepository();
        const telemetry = await gf.buildTelemetry();
        const agentExecution = await new AgentExecutionBuilder().build({ executionService, factory: gf, telemetry });
        const registry = gf.buildRegistryPublisher?.() ?? null;
        const agentServer = new AgentServer({
            agentRepository,
            executionService,
            agentExecution,
            authenticationService: gf.buildAuthentication(),
            registry,
        });
        await gf.startTransports(agentServer);
        // Publish the whole catalog to the agent registry once this server can serve
        // its cards — in the background: the gateway may come up after this server.
        if (registry) registry.publishAtStartup(() => agentServer.publishAll());
        return agentServer;
    }
}