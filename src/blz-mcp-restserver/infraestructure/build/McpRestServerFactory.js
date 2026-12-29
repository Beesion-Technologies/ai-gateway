// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('McpRestServerFactory');

const RedisSessionRepository      = require('../../../blz-ai-gateway/infraestructure/output/repository/session/RedisSessionRepository.js');
const McpEntityRepository         = require('../output/repository/McpEntityRepository.js');
const MongoDbDocumentRepository   = require('../../../blz-ai-gateway/infraestructure/output/repository/document/MongoDbDocumentRepository.js');
const McpRestServerAdminHttpAdapter = require('../input/McpRestServerAdminHttpAdapter.js');
const { startMcpTransports }      = require('../../../blz-ai-gateway/infraestructure/build/McpServerTransportsStarter.js');
const AuthenticationResolver      = require('../../../blz-ai-gateway/infraestructure/build/AuthenticationResolver.js');
const LoggingResolver = require('../../../blz-ai-gateway/infraestructure/build/LoggingResolver.js');
const TelemetryResolver           = require('../../../blz-ai-gateway/infraestructure/build/TelemetryResolver.js');
const Helpers                     = require('@blazedpath/commons').Helpers;

/**
 * McpRestServerFactory — resolves persistence repositories from config.
 *
 * Mirrors the pattern of GatewayFactory in blz-ai-gateway.
 *
 * ─── Usage ────────────────────────────────────────────────────────────────────
 *
 *   const factory = new McpRestServerFactory(config);
 *   const sessionRepo = factory.buildSession();
 *   const entityRepo  = factory.buildEntity('McpTools');
 *   await factory.startTransports(mcpServer);
 *
 * ─── Config shape ─────────────────────────────────────────────────────────────
 *
 *   authentication:                # optional — defaults to { adapter: 'none' } (open access).
 *     adapter: local                # local | keycloak | keycloak-basic | azure-entra-id | mock
 *     type:    apikey               # local-only: bearer | basic | apikey
 *     header:  X-Api-Key
 *     value:   $BEE_AI_APY_KEY
 *   # Applies uniformly to every configured transport (admin http API +
 *   # httpSse/webSocket MCP protocol) — all share this one McpRestServer
 *   # instance and therefore the same auth policy.
 *
 *   security:
 *     trustedCallerUsernames:      # optional — default [] (none). Usernames, as
 *       - ai-gateway               # authenticated above, allowed to forward an end
 *                                  # user's bearer in `_meta.authorization` (AI Gateway
 *                                  # connection with propagateAuth). Ignored from anyone
 *                                  # else. Comma-separated string accepted.
 *
 *   telemetry:                    # optional — defaults to { adapter: 'noop' }
 *     adapter: otel                 # noop | otel
 *     serviceName: mcp-rest-server
 *
 *   transports:
 *     http:                          # McpRestServerAdminHttpAdapter — admin API
 *       host: $MCP_SERVER_HOST       # (registerService/searchServices/searchTools/...),
 *       port: $MCP_SERVER_HTTP_PORT  # NOT the generic MCP JSON-RPC protocol — see httpSse/webSocket for that.
 *       swagger:                     # optional — defaults to { enabled: true }
 *         enabled:  true
 *         specPath: /custom/admin.openapi.yaml   # optional override
 *     httpSse:
 *       host: $MCP_SERVER_HOST
 *       port: $MCP_SERVER_HTTP_SSE_PORT
 *       swagger:                     # optional — defaults to { enabled: true }
 *         enabled: true
 *     webSocket:
 *       host: $MCP_SERVER_HOST
 *       port: $MCP_SERVER_WS_PORT
 *       asyncapi:                    # optional — defaults to { enabled: true }
 *         enabled: true
 *
 *   persistence:
 *     usecases:
 *       service:  { adapter: mongodb, collection: McpServices }
 *       tool:     { adapter: mongodb, collection: McpTools }
 *       prompt:   { adapter: mongodb, collection: McpPrompts }
 *       resource: { adapter: mongodb, collection: McpResources }
 *       session:  { adapter: redis,   prefix: "mcp:sessions:" }
 *     connections:
 *       mongodb:
 *         url:  mongodb://localhost:27017
 *         db:   my-db
 *         ssl:  false          (optional)
 *       redis:
 *         host: localhost
 *         port: 6379
 *         password: secret     (optional)
 *         tls:  false          (optional)
 */
module.exports = class McpRestServerFactory {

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

    // ─── Transports ───────────────────────────────────────────────────────────

    /**
     * Starts all configured transports for the given mcpServer instance, through
     * the shared McpServerTransportsStarter. Here `transports.http` is this
     * server's admin API (McpRestServerAdminHttpAdapter), not the generic MCP
     * JSON-RPC transport — MCP itself is spoken over httpSse/webSocket.
     *
     * @param {object} mcpServer
     * @returns {Promise<Array<{ key: string, host: string, port: number, adapter: object }>>}
     *   The started listeners (empty when none configured).
     */
    async startTransports(mcpServer) {
        const listeners = await startMcpTransports({
            mcpServer,
            transports:  this._cfg.transports,
            name:        this._cfg.name    ?? 'mcp-rest-server',
            version:     this._cfg.version ?? '1.0.0',
            httpAdapter: McpRestServerAdminHttpAdapter,
            httpOptions: { healthService: this.buildHealthService() },
        });
        if (!listeners.length) log.warn('No transports configured.');
        return listeners;
    }

    /** Liveness/readiness of this MCP REST server (its own connections). */
    buildHealthService() {
        if (!this._health) {
            const HealthService = require('../../../blz-ai-gateway/application/core/health/HealthService.js');
            const HealthChecks = require('../../../blz-ai-gateway/infraestructure/build/HealthChecks.js');
            this._health = new HealthService({ service: this._cfg.name ?? 'mcp-rest-server', checks: HealthChecks.fromConfig(this._cfg) });
        }
        return this._health;
    }

    // ─── Authentication ───────────────────────────────────────────────────────

    /**
     * Builds the AuthenticationService gating McpRestServer's own HTTP surface
     * (admin API + MCP protocol transports). Returns null (open access) when
     * `authentication` is unset or `adapter: 'none'` — same default as every
     * other axis.
     *
     * @returns {import('../../../blz-ai-gateway/application/core/AuthenticationService')|null}
     */
    buildAuthentication() {
        return AuthenticationResolver.build(this._cfg.authentication ?? {});
    }

    /**
     * `security.trustedCallerUsernames` — array, or comma-separated string (env var).
     * @returns {string[]}
     */
    buildTrustedCallerUsernames() {
        const v = this._cfg.security?.trustedCallerUsernames;
        const list = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : []);
        return list.map(x => String(x).trim()).filter(Boolean);
    }

    // ─── Telemetry ────────────────────────────────────────────────────────────

    /**
     * Builds the ITelemetryAdapter used for the `mcp.tool.call` span opened
     * around every tool call (see McpRestServer.callTool()). Returns a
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

    // ─── Repositories ─────────────────────────────────────────────────────────

    /**
     * Builds a RedisSessionRepository wired with the redis connection config.
     * @returns {RedisSessionRepository}
     */
    buildSession() {
        const { prefix } = this._usecase('session');
        return new RedisSessionRepository(this._connectionCfg('redis'), prefix);
    }

    /**
     * Builds a McpEntityRepository wired with the mongodb connection config.
     * @param {string} collection - e.g. 'McpTools', 'McpResources'
     * @returns {McpEntityRepository}
     */
    buildEntity(collection) {
        return new McpEntityRepository(collection, this._connectionCfg('mongodb'));
    }

    /**
     * Builds a MongoDbDocumentRepository wired with the mongodb connection config.
     * @param {string} collection - e.g. 'McpServices', 'McpPrompts'
     * @returns {MongoDbDocumentRepository}
     */
    buildDocument(collection) {
        return new MongoDbDocumentRepository(collection, this._connectionCfg('mongodb'));
    }

    buildServiceRepository() {
        const { adapter, collection } = this._usecase('service');
        if (!collection) throw new Error('[McpRestServerFactory] persistence.usecases.service requires collection');
        return this._resolveDocument(adapter, collection);
    }

    buildToolRepository() {
        const { adapter, collection } = this._usecase('tool');
        if (!collection) throw new Error('[McpRestServerFactory] persistence.usecases.tool requires collection');
        return this._resolveDocument(adapter, collection);
    }

    buildPromptRepository() {
        const { adapter, collection } = this._usecase('prompt');
        if (!collection) throw new Error('[McpRestServerFactory] persistence.usecases.prompt requires collection');
        return this._resolveDocument(adapter, collection);
    }

    buildResourceRepository() {
        const { adapter, collection } = this._usecase('resource');
        if (!collection) throw new Error('[McpRestServerFactory] persistence.usecases.resource requires collection');
        return this._resolveDocument(adapter, collection);
    }

    // ─── Private ──────────────────────────────────────────────────────────────

    _usecase(usecase) {
        const cfg = this._cfg.persistence?.usecases?.[usecase];
        if (!cfg || !cfg.adapter) throw new Error(`[McpRestServerFactory] persistence.usecases.${usecase} requires { adapter, collection|prefix }`);
        return cfg;
    }

    _resolveDocument(adapter, collection) {
        if (adapter === 'mongodb') {
            if (collection.endsWith('Tools')) return new McpEntityRepository(collection, this._connectionCfg('mongodb'));
            return new MongoDbDocumentRepository(collection, this._connectionCfg('mongodb'));
        }
        throw new Error(`Unknown document adapter: "${adapter}"`);
    }

    _connectionCfg(technology) {
        return this._cfg.persistence?.connections?.[technology] ?? {};
    }
};