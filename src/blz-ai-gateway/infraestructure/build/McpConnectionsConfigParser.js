// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { el } = require("zod/v4/locales");

/**
 * McpConnectionsConfigParser
 *
 * Normalises MCP (and Agent) connection config from two supported input shapes
 * into the internal array format consumed by the gateway core.
 *
 * ─── Shape A — Claude Code format  (NEW, recommended) ────────────────────────
 *
 *   mcpServers:                           # or agentServers
 *     blz-mcp-restserver:
 *       command:   node
 *       transport: stdio                  # optional — default: 'stdio'
 *       implements:                       # optional — default: all capabilities
 *         - tools
 *         - resources
 *         - prompts
 *       args:    [$BLZ_MCP_RESTSERVER_PATH]
 *       env:                              # flat key→value object
 *         MONGODB_CONNECTION: $LOCAL_MONGODB_CONNECTION
 *         NPM_CONFIG_@blazedpath:registry: https://…
 *         NPM_CONFIG_//…/:_auth:          $NPM_REGISTRY_AUTH
 *         NPM_CONFIG_//…/:always-auth:    "true"
 *
 *   NPM_CONFIG_* keys in env replace the old npmrc array.
 *   npm reads them natively from the environment — no .npmrc file needed.
 *
 * ─── Shape B — Legacy internal array format (backward-compatible) ─────────────
 *
 *   mcpConnections:                       # or agentConnections
 *     - name:      blz-mcp-restserver
 *       transport: stdio                  # optional — default: 'stdio'
 *       implements:                       # optional — default: all capabilities
 *         - tools
 *       command: node
 *       args:    [$BLZ_MCP_RESTSERVER_PATH]
 *       npmrc:                            # converted → NPM_CONFIG_* env vars
 *         - key:   "@blazedpath:registry"
 *           value: https://…
 *       env:                              # array of {key, value}
 *         - key:   MONGODB_CONNECTION
 *           value: $LOCAL_MONGODB_CONNECTION
 *
 * ─── Internal output shape ────────────────────────────────────────────────────
 *
 *   Array of:
 *   {
 *     name:       string     — server identifier
 *     implements: string[]   — capability tags  (default: ALL_CAPABILITIES)
 *     transport:  string     — 'stdio' | 'sse' | 'ws'  (default: 'stdio')
 *     command:    string     — executable
 *     args:       string[]   — CLI arguments
 *     env:        object[]   — [{ key, value }]  — NPM_CONFIG_* included here
 *     headers:    object     — optional, url-based transports only; static
 *                              headers sent with every request (Auth A)
 *     timeout:    number     — optional; request timeout in ms
 *     propagateAuth: boolean — optional, default false; forward the caller's own
 *                              bearer token (OAuth2/OIDC) to this server on every
 *                              tool call / task — see CallerCredentials
 *     domain:     string     — optional; stamped onto every tool/resource/prompt
 *                              (McpGateway) or agent card/skill (AgentGateway)
 *                              registered through this connection — see
 *                              TenantDomainResolver for how it's used to filter
 *                              listings by the caller's Tenant.domains
 *   }
 *
 * ─── Usage ────────────────────────────────────────────────────────────────────
 *
 *   // MCP connections
 *   parser.parseMcp(cfg)    // reads mcpServers | mcpConnections
 *
 *   // Agent connections
 *   parser.parseAgent(cfg)  // reads agentServers | agentConnections
 */
class McpConnectionsConfigParser {

    // ─── Defaults ─────────────────────────────────────────────────────────────

    static ALL_CAPABILITIES = ['tools', 'resources', 'prompts'];

    // ─── Public API ───────────────────────────────────────────────────────────

    /**
     * Parse MCP connections.
     * Reads `mcpServers` (Shape A) or `mcpConnections` (Shape B).
     *
     * @param  {object} cfg
     * @returns {object[]}
     */
    parseMcp(cfg = {}) {
        if (cfg.mcpServers && !Array.isArray(cfg.mcpServers)) {
            return this._fromClaudeCodeFormat(cfg.mcpServers, true);
        }
        if (Array.isArray(cfg.mcpConnections)) {
            return cfg.mcpConnections.map(e => this._normaliseLegacyEntry(e, true));
        }
        return [];
    }

    /**
     * Parse Agent connections.
     * Reads `agentServers` (Shape A) or `agentConnections` (Shape B).
     * Agents do not have `implements` — it is omitted from the output.
     *
     * @param  {object} cfg
     * @returns {object[]}
     */
    parseAgent(cfg = {}) {
        if (cfg.agentServers && !Array.isArray(cfg.agentServers)) {
            return this._fromClaudeCodeFormat(cfg.agentServers, false);
        }
        if (Array.isArray(cfg.agentConnections)) {
            return cfg.agentConnections.map(e => this._normaliseLegacyEntry(e, false));
        }
        return [];
    }

    // ─── Shape A → Internal ───────────────────────────────────────────────────

    _fromClaudeCodeFormat(servers, withImplements) {
        return Object.entries(servers).map(([name, server]) => {
            // websocket-reverse connections have no command — they connect through active sessions
            const entry = {
                name,
                transport: server.transport ?? 'stdio',
            }
            if (entry.transport === 'stdio') {
                this._require(server, ['command'], `server "${name}"`);
                entry.command = server.command ?? null;
                entry.args = server.args ?? [];
                entry.env = this._objectToKvArray(server.env ?? {});
            } else if (entry.transport === 'websocket-reverse') {
                // No command, no url — the client (GatewayClient) is the one holding
                // the active /sessions WebSocket; the gateway calls back through it
                // using metadata.origin.sessionId.
            } else {
                this._require(server, ['url'], `server "${name}" with transport "${entry.transport}"`);
                entry.url = server.url;
                entry.pathPrefix = server.pathPrefix ?? null;
            }
            this._copyClientOptions(server, entry);
            if (server.prefix != null) entry.prefix = server.prefix;
            if (server.domain != null) entry.domain = server.domain;
            // Opt-in: forward the caller's own bearer token to this server
            // (McpGateway.callTool / AgentGateway._withCallerAuth).
            if (server.propagateAuth != null) entry.propagateAuth = server.propagateAuth === true || server.propagateAuth === 'true';
            if (withImplements) {
                entry.implements = server.implements ?? McpConnectionsConfigParser.ALL_CAPABILITIES;
            }
            return entry;
        });
    }

    // ─── Shape B → Internal ───────────────────────────────────────────────────

    _normaliseLegacyEntry(entry, withImplements) {
        // Convert env array [{key, value}] → flat object for merging
        const env = this._kvArrayToObject(entry.env ?? []);

        // Convert npmrc [{key, value}] → NPM_CONFIG_* env vars and merge
        const npmrcEnv = this._npmrcToEnv(entry.npmrc ?? []);

        // Merge and convert back to [{key, value}] — npmrc entries come first,
        // explicit env takes precedence via spread order.
        const mergedEnv = this._objectToKvArray({ ...npmrcEnv, ...env });

        const result = {
            name: entry.name,
            transport: entry.transport ?? 'stdio',
            command: entry.command,
            args: entry.args ?? [],
            env: mergedEnv,
        };
        if (entry.url != null) result.url = entry.url;
        if (entry.pathPrefix != null) result.pathPrefix = entry.pathPrefix;
        this._copyClientOptions(entry, result);
        if (entry.prefix != null) result.prefix = entry.prefix;
        if (entry.domain != null) result.domain = entry.domain;
        if (entry.propagateAuth != null) result.propagateAuth = entry.propagateAuth === true || entry.propagateAuth === 'true';
        if (withImplements) {
            result.implements = entry.implements ?? McpConnectionsConfigParser.ALL_CAPABILITIES;
        }
        return result;
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Copies the client options every transport factory passes straight to its
     * client constructor (McpGatewayBuilder / AgentGatewayBuilder):
     *   headers — static headers (e.g. a service `Authorization`) for the
     *             url-based transports (http, httpsse, websocket); `$VAR`
     *             values are resolved later by ConnectionService.resolveEnvDeep.
     *             Ignored for stdio / websocket-reverse, which have no HTTP layer.
     *   timeout — request timeout in ms, for every transport whose client takes
     *             one (McpStdioClient reads MCP_TIMEOUT from `env` instead).
     *             A numeric string is converted; a `$VAR` is left as-is.
     */
    _copyClientOptions(source, target) {
        const hasHttpLayer = !['stdio', 'websocket-reverse'].includes(target.transport);
        if (hasHttpLayer && source.headers != null) {
            if (typeof source.headers !== 'object' || Array.isArray(source.headers)) {
                throw new Error(`[McpConnectionsConfigParser] server "${target.name}": "headers" must be an object of header → value`);
            }
            target.headers = Object.fromEntries(
                Object.entries(source.headers).map(([k, v]) => [k, String(v)])
            );
        }
        if (source.timeout != null) {
            const n = Number(source.timeout);
            target.timeout = typeof source.timeout === 'string' && !/^\s*\d+\s*$/.test(source.timeout)
                ? source.timeout
                : n;
            if (typeof target.timeout === 'number' && !(n > 0)) {
                throw new Error(`[McpConnectionsConfigParser] server "${target.name}": "timeout" must be a positive number of ms`);
            }
        }
    }

    /**
     * Converts [{key, value}, …] → { key: value, … }
     */
    _kvArrayToObject(arr) {
        return Object.fromEntries((arr ?? []).map(({ key, value }) => [key, value]));
    }

    /**
     * Converts { key: value, … } → [{key, value}, …]
     * Used to normalise Shape A (flat object) env to the internal array format.
     */
    _objectToKvArray(obj) {
        return Object.entries(obj ?? {}).map(([key, value]) => ({ key, value: String(value) }));
    }

    /**
     * Converts npmrc [{key, value}] entries to NPM_CONFIG_* environment variables.
     *
     * npm resolves NPM_CONFIG_<key> natively from the environment, where the
     * key is uppercased and special characters are replaced with underscores —
     * EXCEPT for scoped registry URLs which npm handles verbatim via a different
     * mechanism. To stay compatible with both npm and the Claude Code convention,
     * we use the NPM_CONFIG_ prefix with the key exactly as written (no transform).
     *
     * Examples:
     *   "@blazedpath:registry"  → NPM_CONFIG_@blazedpath:registry
     *   "//host/:_auth"         → NPM_CONFIG_//host/:_auth
     */
    _npmrcToEnv(npmrc) {
        return Object.fromEntries(
            (npmrc ?? []).map(({ key, value }) => [`NPM_CONFIG_${key}`, value])
        );
    }

    _require(obj, fields, context) {
        const missing = fields.filter(f => obj[f] == null);
        if (missing.length) {
            throw new Error(`[McpConnectionsConfigParser] ${context} is missing required fields: ${missing.join(', ')}`);
        }
    }
}

module.exports = McpConnectionsConfigParser;