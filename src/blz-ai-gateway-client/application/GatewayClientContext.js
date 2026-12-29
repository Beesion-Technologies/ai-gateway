// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * GatewayClientContext — shared transport/session/telemetry state for the four
 * domain clients (AiMcpClient, AiA2aClient, AiLlmClient, AiConversationClient).
 *
 * Owns the single RPC transport and /sessions WebSocket connection so that
 * connect()/close() run exactly once regardless of how many domain clients
 * are built on top of it — see GatewayClient (the facade that wires this up).
 */
module.exports = class GatewayClientContext {

    /**
     * @param {object} opts
     * @param {object} opts.rpcTransport       - AiGatewayClient* (Http | HttpSse | WebSocket)
     * @param {object} [opts.sessionTransport] - GatewayClientWsTransport (WebSocket only)
     * @param {object} [opts.telemetry]        - ITelemetryAdapter.
     *   Exposed mainly so GatewayClientBuilder's `_dispatchMcp` can open a `tool.call`
     *   span for locally-executed `websocket-reverse` tool calls, and so `close()`
     *   below can flush it on shutdown (same pattern as `AiGateway.close()`).
     */
    constructor({ rpcTransport, sessionTransport = null, localMcpGateway = null, telemetry = null }) {
        this._rpc = rpcTransport;
        this._session = sessionTransport;
        this._localMcpGateway = localMcpGateway;
        this._telemetry = telemetry;
        this._userInfo = {};
    }

    get rpc() { return this._rpc; }
    get localMcpGateway() { return this._localMcpGateway; }
    get telemetry() { return this._telemetry; }

    // ─── Session ──────────────────────────────────────────────────────────────

    get isConnected() {
        return typeof this._rpc.isConnected !== 'undefined'
            ? this._rpc.isConnected
            : true;
    }

    // ─── Context & metadata ───────────────────────────────────────────────────────

    /**
     * Returns the internal context fields contributed by this client.
     *
     * @returns {object}
     */
    _context() {
        return {
            sessionId: this._session?.sessionId ?? null,
            ...this.getUserInfo()
        };
    }

    /**
     * Returns user info fetched from the server after authentication.
     * Informational — for display purposes only.
     *
     * @returns {{ username: string|null, roles: string[] }}
     */
    getUserInfo() {
        return { ...this._userInfo };
    }

    /**
     * Merges internal context with caller-supplied metadata.
     * Context fields are defaults — caller metadata takes precedence.
     *
     * @param {object} [metadata={}]
     * @returns {object}
     */
    getMetadata(metadata = {}) {
        return { ...this._userInfo, ...this._context(), ...metadata };
    }

    /**
     * Injects context metadata into a task payload.
     *
     * @param {object} payload
     * @returns {object}
     */
    injectMetadata(payload) {
        if (!payload?.message) return payload;
        return {
            ...payload,
            message: {
                ...payload.message,
                metadata: this.getMetadata(payload.message.metadata)
            }
        };
    }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async connect() {
        const tasks = [];
        if (typeof this._rpc.connect === 'function') tasks.push(this._rpc.connect());
        if (this._session) tasks.push(this._session.connect());
        if (tasks.length) await Promise.all(tasks);
        // Fetch user info from server after authentication
        try {
            this._userInfo = await this._rpc.getUserInfo();
        } catch {
            this._userInfo = {};
        }
        // Sync full context (including sessionId) into transport metadata
        // so every _rpc call carries sessionId automatically
        if (this._rpc._metadata !== undefined) {
            this._rpc._metadata = this.getMetadata();
        }
    }

    async close() {
        const tasks = [];
        if (typeof this._rpc.close === 'function') tasks.push(this._rpc.close());
        if (this._session) tasks.push(this._session.close());
        // localMcpGateway cleanup — connections are managed by ConnectionService
        if (tasks.length) await Promise.all(tasks);
        // OTel batches spans/metrics — without this, any span opened for a
        // websocket-reverse tool call is lost if the process exits right after
        // close().
        await this._telemetry?.flush();
    }

    // ─── Sessions ─────────────────────────────────────────────────────────────
    async listSessions(filters = {}) { return this._rpc.listSessions(filters); }
    async cleanOrphanSessions() { return this._rpc.cleanOrphanSessions(); }
    async getSession(sessionId) { return this._rpc.getSession(sessionId); }
    async deleteSession(sessionId) { return this._rpc.deleteSession(sessionId); }

    // ─── Status ───────────────────────────────────────────────────────────────
    async getStatus() { return this._rpc.getStatus(); }
};
