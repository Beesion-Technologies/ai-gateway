// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AiGatewayClientHttp       = require('../../../blz-ai-gateway/infraestructure/output/aiGateway/AiGatewayClientHttp.js');
const AiGatewayClientHttpSse    = require('../../../blz-ai-gateway/infraestructure/output/aiGateway/AiGatewayClientHttpSse.js');
const AiGatewayClientWebSocket  = require('../../../blz-ai-gateway/infraestructure/output/aiGateway/AiGatewayClientWebSocket.js');
const GatewayClientWsTransport  = require('../input/GatewayClientWsTransport.js');

/**
 * GatewayClientFactory — creates the appropriate transports for GatewayClient.
 *
 * Mirrors the pattern of GatewayFactory in blz-ai-gateway.
 *
 * ─── Config shape ─────────────────────────────────────────────────────────────
 *
 *   gateway:
 *     host:      localhost
 *     port:      5003          # required — same param for all transports
 *     name:      "workspace/solution"
 *     username:  test-admin
 *     password:  $PASSWORD
 *     transport: websocket     # websocket | http | httpSse  (default: websocket)
 *     timeout:   30000
 *     pingInterval: 60000
 */
module.exports = class GatewayClientFactory {

    /**
     * @param {object} config  - Resolved config (env vars already substituted).
     */
    constructor(config = {}) {
        this._cfg = config.gateway ?? config;
    }

    // ─── Port helper ──────────────────────────────────────────────────────────

    _port() {
        // Accepts both 'port' (new unified) and legacy 'wsPort'/'httpPort'/'ssePort'
        return parseInt(this._cfg.port ?? this._cfg.wsPort ?? this._cfg.httpPort ?? this._cfg.ssePort, 10);
    }

    // ─── RPC transport ────────────────────────────────────────────────────────

    /**
     * Builds the RPC transport — used for all AiGateway method calls.
     * The transport type is determined by gateway.transport in config.
     *
     * @returns {AiGatewayClientHttp|AiGatewayClientHttpSse|AiGatewayClientWebSocket}
     */
    buildRpcTransport() {
        const transport = (this._cfg.transport ?? 'websocket').toLowerCase();

        switch (transport) {
            case 'http':
                return this._buildHttp();
            case 'httpsse':
            case 'httpSse':
                return this._buildHttpSse();
            case 'websocket':
            case 'ws':
                return this._buildWebSocket();
            default:
                throw new Error(`[GatewayClientFactory] Unknown transport: "${transport}". Use websocket | http | httpSse`);
        }
    }

    /**
     * Builds the session transport — used for /sessions (WebSocket only).
     * Returns null if transport is not WebSocket.
     *
     * @returns {GatewayClientWsTransport|null}
     */
    buildSessionTransport() {
        const transport = (this._cfg.transport ?? 'websocket').toLowerCase();
        if (transport !== 'websocket' && transport !== 'ws') return null;
        return this._buildWsSession();
    }

    // ─── Private builders ─────────────────────────────────────────────────────

    _buildHttp() {
        const { host } = this._cfg;
        const port = this._port();
        if (!host || !port) throw new Error('[GatewayClientFactory] gateway.host and gateway.port are required for http transport');
        return new AiGatewayClientHttp({
            url: `http://${host}:${port}`
        });
    }

    _buildHttpSse() {
        const { host, username, password, timeout } = this._cfg;
        const port = this._port();
        if (!host || !port) throw new Error('[GatewayClientFactory] gateway.host and gateway.port are required for httpSse transport');
        const headers = this._authHeaders(username, password);
        return new AiGatewayClientHttpSse({
            url:     `http://${host}:${port}`,
            headers,
            timeout: timeout ?? 30000,
        });
    }

    _buildWebSocket() {
        const { host, username, password, timeout } = this._cfg;
        const port = this._port();
        if (!host || !port) throw new Error('[GatewayClientFactory] gateway.host and gateway.port are required for websocket transport');
        const headers = this._authHeaders(username, password);
        return new AiGatewayClientWebSocket({
            url:     `ws://${host}:${port}/`,
            headers,
            timeout: timeout ?? 30000,
        });
    }

    _buildWsSession() {
        const { host, name, repository, solution, username, password, timeout, pingInterval } = this._cfg;
        const port = this._port();
        if (!host || !port) throw new Error('[GatewayClientFactory] gateway.host and gateway.port are required for session transport');
        return new GatewayClientWsTransport({
            url:          `ws://${host}:${port}`,
            name:         name ?? `client-${Date.now()}`,
            repository:   repository ?? null,
            solution:     solution ?? null,
            username,
            password,
            timeout:      timeout      ?? 30000,
            pingInterval: pingInterval ?? 60000,
        });
    }

    _authHeaders(username, password) {
        if (!username || !password) return {};
        const token = Buffer.from(`${username}:${password}`).toString('base64');
        return { Authorization: `Basic ${token}` };
    }
};