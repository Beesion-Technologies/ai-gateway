// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpWebSocketReverseClient');

const { randomUUID } = require('crypto');
const ForbiddenError = require('../../../application/helper/ForbiddenError.js');

/** The calls waiting for an answer on each session's socket: one listener per socket, however many calls. */
const sockets = new WeakMap(); // ws → Map(id → { resolve, reject, timer })

function pendingOf(ws) {
    if (sockets.has(ws)) return sockets.get(ws);
    const pending = new Map();
    sockets.set(ws, pending);
    const take = (id) => {
        const call = pending.get(id);
        if (call) { clearTimeout(call.timer); pending.delete(id); }
        return call;
    };
    ws.on('message', (raw) => {
        if (!pending.size) return;
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        const call = msg && typeof msg === 'object' ? take(msg.id) : null;
        if (!call) return;
        if (msg.error) call.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else call.resolve(msg.result);
    });
    ws.on('close', () => { for (const id of [...pending.keys()]) take(id).reject(new Error('[McpWebSocketReverseClient] the session was closed')); });
    return pending;
}

/**
 * McpWebSocketReverseClient — MCP client for websocket-reverse connections.
 *
 * Instead of connecting TO a server, this client sends MCP JSON-RPC requests
 * THROUGH an existing WebSocket held by a GatewayClient (IDE session).
 *
 * The ws object is resolved at call time from SessionService using
 * metadata.origin.sessionId — the session of
 * whoever originated the call chain, not the identity of this connection.
 * This means the tool executes in the local environment of the specific
 * user who sent the task, even if relayed through intermediate services.
 *
 * Session resolution:
 *   - getSession(metadata)        — resolves by metadata.origin.sessionId. Required for tool/resource/prompt calls.
 *   - firstAvailableSession()     — returns the first active session. Used by list* methods when no metadata is provided.
 *
 * Protocol (same as McpWebSocketClient):
 *   → { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments } }
 *   ← { jsonrpc: '2.0', id, result: { content, isError } }
 *
 * Usage:
 *   const client = new McpWebSocketReverseClient({ sessionService, timeout: 120000 });
 *   await client.listTools();                        // uses first available session
 *   await client.listTools({}, metadata);            // uses session from metadata.origin.sessionId
 *   await client.callTool(toolName, args, metadata); // always requires metadata.origin.sessionId
 */
module.exports = class McpWebSocketReverseClient {

    /**
     * @param {object} opts
     * @param {SessionService} opts.sessionService        - SessionService instance.
     * @param {object}         [opts.metadata={}]         - Caller identity.
     * @param {object}         [opts.metadata.origin]      - Identity of whoever originated the call chain.
     * @param {string|null}    [opts.metadata.origin.sessionId] - Session ID to route this client's calls through.
     * @param {number}         [opts.timeout=120000]      - Per-call timeout in ms. Matches the
     *                                                       default of every other MCP client
     *                                                       transport (McpWebSocketClient,
     *                                                       McpHttpClient, McpHttpSseClient) —
     *                                                       this path has strictly more hops
     *                                                       (gateway → client → local MCP server)
     *                                                       so it should never be shorter.
     */
    constructor({ sessionService, metadata = {}, timeout = 120000 }) {
        this._sessionService = sessionService;
        this._sessionId      = metadata?.origin?.sessionId ?? null;
        this._timeout        = timeout;
    }

    get isConnected()  { return true; }
    get isStateless()  { return true; }
    async connect()    { return this; }
    async close()      { return this; }

    // ─── Session resolution ────────────────────────────────────────────────────

    /**
     * Resolves the session ws for this client instance.
     * Uses sessionId if provided, otherwise falls back to first available session.
     *
     * @returns {object} Session object with a valid open ws.
     */
    _resolveSession() {
        const session = this._sessionId
            ? this._sessionService.getSessionWs(this._sessionId)
            : this._sessionService.firstAvailableSessionWs();
        if (!session) throw new Error(`[McpWebSocketReverseClient] No active session${this._sessionId ? ': ' + this._sessionId : ''}`);
        return session;
    }

    /**
     * The caller's own session, never another one: these calls run on a user's machine, and a
     * caller without a session (an API key over HTTP or MCP) must not reach somebody else's.
     */
    _requireOwnSession() {
        if (!this._sessionId) {
            throw new ForbiddenError('this tool, resource or prompt runs in the caller\'s own client session, and this call has none', 'SESSION_REQUIRED');
        }
        return this._resolveSession();
    }

    // ─── MCP protocol ─────────────────────────────────────────────────────────

    async initialize(_params) {
        return {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'websocket-reverse', version: '1.0.0' }
        };
    }

    /**
     * Lists tools. Uses first available session if metadata is not provided.
     *
     * @param {object} [params={}]
     * @param {object} [metadata]
     */
    async listTools(params = {}) {
        return this._rpc('tools/list', params, this._resolveSession());
    }

    /**
     * Calls a tool. Always requires metadata.origin.sessionId (resolved at construction time).
     *
     * @param {string} name
     * @param {object} [args={}]
     * @param {object} [metadata={}]
     * @param {string} [metadata.traceparent] - W3C traceparent string for the
     *   caller's active `tool.call` span — forwarded
     *   as a `tools/call` param since this transport has no HTTP headers. Lets
     *   the receiving side (GatewayClientBuilder._dispatchMcp) open a child
     *   span for the locally-executed tool instead of that hop staying dark.
     */
    async callTool(name, args = {}, metadata = {}) {
        return this._rpc('tools/call', { name, arguments: args, traceparent: metadata?.traceparent ?? null }, this._requireOwnSession());
    }

    /**
     * Lists resources. Uses first available session if metadata is not provided.
     *
     * @param {object} [params={}]
     * @param {object} [metadata]
     */
    async listResources(params = {}) {
        return this._rpc('resources/list', params, this._resolveSession());
    }

    /**
     * Reads a resource by URI. Always requires metadata.origin.sessionId (resolved at construction time).
     *
     * @param {string} uri
     */
    async readResource(uri) {
        return this._rpc('resources/read', { uri }, this._requireOwnSession());
    }

    /**
     * Lists prompts. Uses first available session if metadata is not provided.
     *
     * @param {object} [params={}]
     * @param {object} [metadata]
     */
    async listPrompts(params = {}) {
        return this._rpc('prompts/list', params, this._resolveSession());
    }

    /**
     * Returns a rendered prompt. Always requires metadata.origin.sessionId (resolved at construction time).
     *
     * @param {string} name
     * @param {object} [args={}]
     */
    async getPrompt(name, args = {}) {
        return this._rpc('prompts/get', { name, arguments: args }, this._requireOwnSession());
    }

    /**
     * Pings the session. Always requires metadata.origin.sessionId (resolved at construction time).
     */
    async ping() {
        return this._rpc('ping', {}, this._resolveSession());
    }

    // ─── RPC ──────────────────────────────────────────────────────────────────

    /**
     * Sends a JSON-RPC request through the session WebSocket and waits for the response.
     *
     * @param {string} method
     * @param {object} params
     * @param {object} session - Resolved session object containing the ws.
     * @returns {Promise<any>}
     */
    async _rpc(method, params, session) {
        const ws = session.ws;
        if (!ws || ws.readyState !== 1 /* OPEN */) {
            throw new Error(`[McpWebSocketReverseClient] WebSocket not open for session: ${session.sessionId}`);
        }

        log.debug(`→ ${method} session=${session.sessionId}`);

        return new Promise((resolve, reject) => {
            // A per-instance counter would collide: isStateless clients get a fresh
            // instance (and a fresh counter) on every call, and concurrent calls in
            // the same turn share the same underlying ws — a UUID can't collide.
            const id  = randomUUID();
            const pending = pendingOf(ws);
            const tid = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`[McpWebSocketReverseClient] Timeout (${this._timeout}ms): ${method} session=${session.sessionId}`));
            }, this._timeout);

            pending.set(id, { resolve, reject, timer: tid });
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        });
    }
};