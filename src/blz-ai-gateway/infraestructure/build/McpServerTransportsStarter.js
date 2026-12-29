// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * McpServerTransportsStarter — starts the MCP protocol listeners declared in a
 * `transports` config block over ONE mcpServer instance (same tools, same auth,
 * same telemetry on every transport — only the listener differs).
 *
 * Shared by every place that exposes an McpRestServer-shaped object over the
 * network: blz-mcp-restserver (McpRestServerFactory) and the embedded MCP server
 * of generated systems (blz-mcp-embedded).
 *
 * ─── Config shape ─────────────────────────────────────────────────────────────
 *
 *   transports:
 *     http:                    # default: McpServerHttpAdapter (stateless MCP JSON-RPC).
 *       host: 0.0.0.0          # blz-mcp-restserver overrides it with its admin API
 *       port: 8080             # (opts.httpAdapter) — see McpRestServerFactory.
 *       swagger:  { enabled: true, specPath: /custom/http.openapi.yaml }
 *     httpSse:
 *       port: 8081
 *       swagger:  { enabled: true }
 *     webSocket:
 *       port: 8082
 *       asyncapi: { enabled: true }
 *
 *   Every transport block also accepts `enabled: false` to skip it while
 *   keeping its config (useful to switch one off from an env/volume override).
 *
 * ─── Behavior ─────────────────────────────────────────────────────────────────
 *
 *   - Validates the whole block (port range, duplicated ports) BEFORE opening
 *     any socket, so a bad config never leaves half the listeners up.
 *   - If one listener fails to start, the ones already started are stopped
 *     and the original error is rethrown.
 */

// The adapters (and with them the MCP SDK and `ws`) are required inside
// startMcpTransports, not here: resolveTransports() is also used by
// EmbeddedMcpConfig, which every generated system loads even with MCP off.

/** Recognized transport keys, in start order. */
const TRANSPORT_KEYS = ['http', 'httpSse', 'webSocket'];

const DEFAULT_HOST = '0.0.0.0';

/**
 * Builds `{ swaggerEnabled, swaggerSpecPath? }` from a transport's optional
 * `swagger: { enabled, specPath }` block. Defaults to enabled.
 */
function swaggerOpts(t) {
    const sw = t.swagger ?? {};
    return { swaggerEnabled: sw.enabled ?? true, ...(sw.specPath ? { swaggerSpecPath: sw.specPath } : {}) };
}

/**
 * Builds `{ asyncapiEnabled, asyncapiSpecPath? }` from a transport's optional
 * `asyncapi: { enabled, specPath }` block. Defaults to enabled.
 */
function asyncapiOpts(t) {
    const aa = t.asyncapi ?? {};
    return { asyncapiEnabled: aa.enabled ?? true, ...(aa.specPath ? { asyncapiSpecPath: aa.specPath } : {}) };
}

/**
 * Returns the active transports as normalized entries, validated.
 * Pure — opens nothing. Exported for callers that need to know the resolved
 * host/port per transport before (or without) starting them.
 *
 * @param {object} [transports]
 * @returns {Array<{ key: 'http'|'httpSse'|'webSocket', host: string, port: number, cfg: object }>}
 * @throws {Error} on an invalid port or a port used by two transports.
 */
function resolveTransports(transports) {
    const t = transports ?? {};
    const entries = [];
    for (const key of TRANSPORT_KEYS) {
        const cfg = t[key];
        if (!cfg || cfg.enabled === false || cfg.enabled === 'false') continue;
        const port = Number(cfg.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error(`[McpServerTransportsStarter] transports.${key}.port must be an integer between 1 and 65535 (got "${cfg.port}")`);
        entries.push({ key, host: cfg.host || DEFAULT_HOST, port, cfg });
    }
    const byPort = new Map();
    for (const e of entries) {
        if (byPort.has(e.port))
            throw new Error(`[McpServerTransportsStarter] transports.${byPort.get(e.port)} and transports.${e.key} both use port ${e.port}`);
        byPort.set(e.port, e.key);
    }
    return entries;
}

/**
 * Starts every active transport over the given mcpServer.
 *
 * @param {object} opts
 * @param {object} opts.mcpServer                    - McpRestServer (or anything with the same surface).
 * @param {object} [opts.transports]                 - `{ http?, httpSse?, webSocket? }` block.
 * @param {string} [opts.name='mcp-server']          - Server name reported over MCP.
 * @param {string} [opts.version='1.0.0']
 * @param {Function} [opts.httpAdapter]              - Class serving `transports.http`. Defaults to
 *   McpServerHttpAdapter (MCP JSON-RPC). Constructed with
 *   `{ mcpServer, host, port, name, version, swaggerEnabled, swaggerSpecPath? }`.
 * @returns {Promise<Array<{ key: string, host: string, port: number, adapter: { start: Function, stop: Function } }>>}
 *   The started listeners (empty if none configured). Call `adapter.stop()` to close each.
 */
async function startMcpTransports({ mcpServer, transports, name = 'mcp-server', version = '1.0.0', httpAdapter, httpOptions = {} } = {}) {
    const entries = resolveTransports(transports);
    if (!entries.length) return [];

    const McpServerHttpSseAdapter   = require('../input/mcpServer/McpServerHttpSseAdapter.js');
    const McpServerWebSocketAdapter = require('../input/mcpServer/McpServerWebSocketAdapter.js');
    httpAdapter = httpAdapter ?? require('../input/mcpServer/McpServerHttpAdapter.js');

    const listeners = entries.map(({ key, host, port, cfg }) => {
        let adapter;
        if (key === 'http')
            adapter = new httpAdapter({ mcpServer, host, port, name, version, ...swaggerOpts(cfg), ...httpOptions });
        else if (key === 'httpSse')
            adapter = new McpServerHttpSseAdapter({ mcpServer, host, port, name, version, ...swaggerOpts(cfg) });
        else
            adapter = new McpServerWebSocketAdapter({ mcpServer, host, port, name, version, ...asyncapiOpts(cfg) });
        return { key, host, port, adapter };
    });

    const results = await Promise.allSettled(listeners.map(l => l.adapter.start()));
    const failed = results.findIndex(r => r.status === 'rejected');
    if (failed !== -1) {
        await Promise.allSettled(listeners
            .filter((_, i) => results[i].status === 'fulfilled')
            .map(l => l.adapter.stop()));
        const { key, port } = listeners[failed];
        const err = results[failed].reason;
        err.message = `[McpServerTransportsStarter] transports.${key} (port ${port}) failed to start: ${err.message}`;
        throw err;
    }
    return listeners;
}

module.exports = { startMcpTransports, resolveTransports, swaggerOpts, asyncapiOpts, TRANSPORT_KEYS };
