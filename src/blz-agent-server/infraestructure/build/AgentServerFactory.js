// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('AgentServerFactory');

const MongoDbDocumentRepository    = require('../../../blz-ai-gateway/infraestructure/output/repository/document/MongoDbDocumentRepository.js');
const TaskRepository               = require('../output/repository/TaskRepository.js');
const StateMongoRepository         = require('../output/repository/StateMongoRepository.js');
const StateRedisRepository         = require('../output/repository/StateRedisRepository.js');
const GatewayClientBuilder         = require('../../../blz-ai-gateway-client/infraestructure/build/GatewayClientBuilder.js');
const AiExecutionService           = require('../../../blz-ai-gateway/application/facade/AiExecutionService.js');
const AgentServerHttpAdapter       = require('../../../blz-ai-gateway/infraestructure/input/agentServer/AgentServerHttpAdapter.js');
const AgentServerHttpSseAdapter    = require('../../../blz-ai-gateway/infraestructure/input/agentServer/AgentServerHttpSseAdapter.js');
const AgentServerWebSocketAdapter  = require('../../../blz-ai-gateway/infraestructure/input/agentServer/AgentServerWebSocketAdapter.js');
const AuthenticationResolver       = require('../../../blz-ai-gateway/infraestructure/build/AuthenticationResolver.js');
const LoggingResolver = require('../../../blz-ai-gateway/infraestructure/build/LoggingResolver.js');
const TelemetryResolver            = require('../../../blz-ai-gateway/infraestructure/build/TelemetryResolver.js');
const Helpers                      = require('@beesionllc/commons').Helpers;
const GatewayRegistryPublisher     = require('../output/registry/GatewayRegistryPublisher.js');

/**
 * AgentServerFactory — resolves persistence repositories from config.
 *
 * Mirrors the pattern of GatewayFactory / McpRestServerFactory.
 *
 * ─── Config shape ─────────────────────────────────────────────────────────────
 *
 *   gateway:
 *     host:      $AI_GATEWAY_HOST
 *     port:      $AI_GATEWAY_HTTP_SSE_PORT
 *     name:      blz-agent-server
 *     transport: httpsse
 *     publishAgents: true          # optional (default true) — publish this server's Agent Cards
 *                                  # to the gateway (A2A curated registry): the full catalog at
 *                                  # startup, then every agent saved/deleted. The gateway accepts
 *                                  # it only for the A2A connection named like this server's
 *                                  # authenticated user (`name`, or `connectionName` if set).
 *     connectionName: blz-agent-server   # optional — defaults to `name`
 *
 *   authentication:                # optional — defaults to { adapter: 'none' } (open access).
 *     adapter: local                # same adapters as GatewayFactory: local | keycloak | keycloak-basic | azure-entra-id | mock
 *     type:    apikey               # local-only: bearer | basic | apikey
 *     header:  X-Api-Key
 *     value:   $BEE_AI_APY_KEY
 *   # Applies uniformly to every configured transport below (http/httpSse/webSocket
 *   # all share the same AgentServer instance and therefore the same auth policy —
 *   # unlike GatewayFactory's AiGateway transports, there's no per-transport override here).
 *
 *   telemetry:                    # optional — defaults to { adapter: 'noop' }
 *     adapter: otel                 # noop | otel
 *     serviceName: blz-agent-server
 *
 *   transports:
 *     http:
 *       host: $AGENT_SERVER_HOST
 *       port: $AGENT_SERVER_HTTP_PORT
 *       swagger:                     # optional — defaults to { enabled: true }
 *         enabled:  true
 *         specPath: /custom/http.openapi.yaml   # optional override
 *     httpSse:
 *       host: $AGENT_SERVER_HOST
 *       port: $AGENT_SERVER_HTTP_SSE_PORT
 *       swagger:                     # optional — defaults to { enabled: true }
 *         enabled: true
 *     webSocket:
 *       host: $AGENT_SERVER_HOST
 *       port: $AGENT_SERVER_WS_PORT
 *       asyncapi:                    # optional — defaults to { enabled: true }
 *         enabled: true
 *
 *   persistence:
 *     usecases:
 *       agent:  { adapter: mongodb, collection: AgentConfigs }
 *       task:   { adapter: redis,   prefix: "agent:tasks:" }
 *       state:  { adapter: redis,   prefix: "agent:state:" }
 *     connections:
 *       mongodb: $MONGODB_CONNECTION
 *       redis:   $REDIS_CONNECTION
 */
module.exports = class AgentServerFactory {

    /** @param {object} [config={}] */
    constructor({ config = {} } = {}) {
        const resolvedConfig = Helpers.resolveEnvDeep(config);
        if (resolvedConfig?.persistence?.connections?.mongodb && typeof resolvedConfig.persistence.connections.mongodb === 'string') {
            resolvedConfig.persistence.connections.mongodb = JSON.parse(resolvedConfig.persistence.connections.mongodb);
        }
        if (resolvedConfig?.persistence?.connections?.redis && typeof resolvedConfig.persistence.connections.redis === 'string') {
            resolvedConfig.persistence.connections.redis = JSON.parse(resolvedConfig.persistence.connections.redis);
        }
        this._cfg = resolvedConfig;
    }

    /** Liveness/readiness of this agent server (its own Mongo/Redis connections). */
    buildHealthService() {
        if (!this._health) {
            const HealthService = require('../../../blz-ai-gateway/application/core/health/HealthService.js');
            const HealthChecks = require('../../../blz-ai-gateway/infraestructure/build/HealthChecks.js');
            this._health = new HealthService({ service: this._cfg.name ?? 'agent-server', checks: HealthChecks.fromConfig(this._cfg) });
        }
        return this._health;
    }

    // ─── Transports ───────────────────────────────────────────────────────────

    /**
     * Starts all configured transports for the given agentServer instance.
     *
     * @param {object} agentServer
     * @returns {Promise<void>}
     */
    async startTransports(agentServer) {
        const t = this._cfg.transports ?? {};

        if (!t || Object.keys(t).length === 0) {
            log.warn('No transports configured.');
            return;
        }

        const host    = (s) => s.host ?? '0.0.0.0';
        const port    = (s) => parseInt(s.port, 10);
        const adapters = [];

        if (t.http)
            adapters.push(new AgentServerHttpAdapter({
                agentServer,
                host: host(t.http),
                port: port(t.http),
                healthService: this.buildHealthService(),
                ...this._swaggerOpts(t.http),
            }));

        if (t.httpSse)
            adapters.push(new AgentServerHttpSseAdapter({
                agentServer,
                host: host(t.httpSse),
                port: port(t.httpSse),
                ...this._swaggerOpts(t.httpSse),
            }));

        if (t.webSocket)
            adapters.push(new AgentServerWebSocketAdapter({
                agentServer,
                host: host(t.webSocket),
                port: port(t.webSocket),
                ...this._asyncapiOpts(t.webSocket),
            }));

        if (adapters.length) await Promise.all(adapters.map(a => a.start()));
    }

    /**
     * Builds { swaggerEnabled, swaggerSpecPath? } from a transport's optional
     * `swagger: { enabled, specPath }` config block. Defaults to enabled.
     */
    _swaggerOpts(t) {
        const sw = t.swagger ?? {};
        return { swaggerEnabled: sw.enabled ?? true, ...(sw.specPath ? { swaggerSpecPath: sw.specPath } : {}) };
    }

    /**
     * Builds { asyncapiEnabled, asyncapiSpecPath? } from a transport's optional
     * `asyncapi: { enabled, specPath }` config block. Defaults to enabled.
     */
    _asyncapiOpts(t) {
        const aa = t.asyncapi ?? {};
        return { asyncapiEnabled: aa.enabled ?? true, ...(aa.specPath ? { asyncapiSpecPath: aa.specPath } : {}) };
    }

    // ─── Authentication ───────────────────────────────────────────────────────

    /**
     * Builds the AuthenticationService gating every HTTP/HttpSse/WebSocket
     * transport route. Returns null (open access) when `authentication` is
     * unset or `adapter: 'none'` — same default as every other axis.
     *
     * @returns {import('../../../blz-ai-gateway/application/core/AuthenticationService')|null}
     */
    buildAuthentication() {
        return AuthenticationResolver.build(this._cfg.authentication ?? {});
    }

    // ─── Telemetry ────────────────────────────────────────────────────────────

    /**
     * Builds the ITelemetryAdapter used for the `agent.task`/`agent.dispatch.*`
     * spans opened around a task's lifecycle (see AgentExecution). Returns a
     * NoopTelemetryAdapter-equivalent (no-op) when `telemetry` is unset or
     * `adapter: 'noop'` — same default as every other axis.
     *
     * @returns {Promise<import('../../../blz-ai-gateway/application/ports/telemetry/ITelemetryAdapter')>}
     */
    async buildTelemetry() {
        return TelemetryResolver.build(this._cfg.telemetry ?? {});
    }

    /**
     * Installs the `logging` config block as the process-wide Log adapter
     * (shared LoggingResolver, same shape as AiGateway's). No block → console.
     * @returns {object|null}
     */
    buildLogging() {
        const cfg = this._cfg.logging;
        const withService = cfg && !cfg.service && this._cfg.telemetry?.serviceName ? { ...cfg, service: this._cfg.telemetry.serviceName } : cfg;
        return LoggingResolver.configure(withService);
    }

    // ─── Execution service ────────────────────────────────────────────────────

    async buildExecutionService() {
        // Also threads `telemetry` through to GatewayClientBuilder — in the
        // distributed deployment (this factory building a networked
        // GatewayClient rather than an in-process AiGateway), that's what
        // gives GatewayClientBuilder's own `websocket-reverse` relay span
        // a real adapter instead of always noop.
        const clientGateway    = await (new GatewayClientBuilder()).build({
            config: { gateway: this._cfg?.gateway, telemetry: this._cfg?.telemetry }
        });
        const executionService = new AiExecutionService({ aiGateway: clientGateway });
        this._gatewayClient = clientGateway;
        return executionService;
    }

    /**
     * Publisher of this server's Agent Cards to the gateway's agent registry, or
     * null when there is no networked gateway client (in-process gateway) or
     * `gateway.publishAgents: false`.
     *
     * @returns {GatewayRegistryPublisher|null}
     */
    buildRegistryPublisher() {
        const g = this._cfg?.gateway;
        const connectionName = g?.connectionName ?? g?.name;
        if (!connectionName || g?.publishAgents === false) return null;
        if (typeof this._gatewayClient?.a2aPublishAgents !== 'function') return null;
        return new GatewayRegistryPublisher({ client: this._gatewayClient, connectionName });
    }

    // ─── Repositories ─────────────────────────────────────────────────────────

    buildAgentRepository() {
        const { adapter, collection } = this._usecase('agent');
        if (!collection) throw new Error('[AgentServerFactory] persistence.usecases.agent requires collection');
        if (adapter === 'mongodb') return new MongoDbDocumentRepository(collection, this._connectionCfg('mongodb'));
        throw new Error(`Unknown agent adapter: "${adapter}"`);
    }

    buildTaskRepository() {
        const { adapter, prefix } = this._usecase('task');
        if (adapter === 'redis') return new TaskRepository({ prefix, ...this._connectionCfg('redis') });
        throw new Error(`Unknown task adapter: "${adapter}"`);
    }

    buildStateRepository() {
        const { adapter, prefix, collection } = this._usecase('state');
        if (adapter === 'redis') return new StateRedisRepository(this._connectionCfg('redis'), prefix);
        if (adapter === 'mongodb') {
            if (!collection) throw new Error('[AgentServerFactory] persistence.usecases.state requires collection for mongodb adapter');
            return new StateMongoRepository(this._connectionCfg('mongodb'), collection);
        }
        throw new Error(`Unknown state adapter: "${adapter}"`);
    }

    // ─── Private ──────────────────────────────────────────────────────────────

    _usecase(usecase) {
        const cfg = this._cfg.persistence?.usecases?.[usecase];
        if (!cfg || !cfg.adapter) throw new Error(`[AgentServerFactory] persistence.usecases.${usecase} requires { adapter, collection|prefix }`);
        return cfg;
    }

    _connectionCfg(technology) {
        return this._cfg.persistence?.connections?.[technology] ?? {};
    }
};