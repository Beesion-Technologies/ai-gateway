// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('GatewayClientWsTransport');

const WebSocket = require('ws');

/**
 * GatewayClientWsTransport — WebSocket transport for GatewayClient.
 *
 * Infrastructure layer. Handles the WS connection lifecycle, authentication,
 * session registration handshake, and heartbeat.
 *
 * The gateway endpoint is ws://host:wsPort/sessions.
 * Protocol:
 *   1. Client connects (Basic auth in headers)
 *   2. Client sends   { method: 'session.register', params: { name } }
 *   3. Gateway sends  { method: 'session.registered', params: { sessionId, name } }
 *   4. Heartbeat:     client sends session.ping, gateway replies session.pong
 */
module.exports = class GatewayClientWsTransport {

    /**
     * @param {object} opts
     * @param {string} opts.url               - Base WS URL. e.g. 'ws://localhost:5003'
     * @param {string} opts.name              - Session name. e.g. 'workspace/solution'
     * @param {string} [opts.username]        - Username for Basic auth.
     * @param {string} [opts.password]        - Password for Basic auth.
     * @param {object} [opts.headers={}]      - Additional WS handshake headers.
     * @param {number} [opts.timeout=30000]   - Connection timeout in ms.
     * @param {number} [opts.pingInterval=60000] - Heartbeat interval in ms (0 = disabled).
     */
    constructor({ url, name, repository = null, solution = null, username, password, headers = {}, timeout = 30000, pingInterval = 60000 }) {
        this._url          = (url || '').replace(/\/+$/, '') + '/sessions';
        this._name         = name;
        this._repository   = repository;
        this._solution     = solution;
        this._timeout      = timeout;
        this._pingInterval = pingInterval;
        this._ws           = null;
        this._sessionId    = null;
        this._pingTimer    = null;
        this._connecting   = null;
        this._onIncoming   = null;   // callback for gateway→client messages (step 2)

        // Build auth headers
        this._headers = { ...headers };
        if (username && password) {
            const token = Buffer.from(`${username}:${password}`).toString('base64');
            this._headers['Authorization'] = `Basic ${token}`;
        }
    }

    get sessionId()   { return this._sessionId; }
    get isConnected() { return this._ws?.readyState === WebSocket.OPEN; }

    /**
     * Registers a handler for incoming gateway requests (tools/list, tools/call).
     * @param {function} fn - async (msg) => response
     */
    onIncoming(fn) { this._onIncoming = fn; }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async connect() {
        if (this._ws) return;
        if (this._connecting) return this._connecting;
        this._connecting = this._doConnect().finally(() => { this._connecting = null; });
        return this._connecting;
    }

    async _doConnect() {
        await new Promise((resolve, reject) => {
            const ws  = new WebSocket(this._url, { headers: this._headers });
            const tid = setTimeout(() => {
                ws.terminate();
                reject(new Error(`GatewayClientWsTransport connect timeout: ${this._url}`));
            }, this._timeout);

            ws.on('open', () => {
                ws.send(JSON.stringify({
                    method: 'session.register',
                    params: {
                        name:       this._name,
                        repository: this._repository,
                        solution:   this._solution,
                    }
                }));
            });

            ws.on('message', (raw) => {
                let msg;
                try { msg = JSON.parse(raw.toString()); } catch { return; }
                if (!msg || typeof msg !== 'object') return;

                if (msg.method === 'session.registered') {
                    clearTimeout(tid);
                    this._sessionId = msg.params.sessionId;
                    this._ws        = ws;
                    this._startPing();
                    ws.removeAllListeners('message');
                    ws.on('message', (r) => this._onMessage(r));
                    log.info(`connected — session=${this._sessionId} name=${msg.params.name}`);
                    resolve();
                }
            });

            ws.on('error', (err) => { clearTimeout(tid); reject(new Error(`GatewayClientWsTransport error: ${err.message}`)); });
            ws.on('close', () => this._onClose());
        });
    }

    async close() {
        this._stopPing();
        if (!this._ws) return;
        await new Promise(resolve => {
            this._ws.once('close', resolve);
            this._ws.close();
        });
        this._ws        = null;
        this._sessionId = null;
    }

    // ─── Message handling ──────────────────────────────────────────────────────

    _onMessage(raw) {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
                if (!msg || typeof msg !== 'object') return;

        if (msg.method === 'session.pong') return;

        // Gateway→client requests (tools/list, tools/call — step 2)
        if (msg.method && this._onIncoming) {
            log.debug(`← incoming: ${msg.method} id=${msg.id}`);
            Promise.resolve(this._onIncoming(msg))
                .then(result => {
                    if (log.isLevelEnabled('debug')) log.debug(`→ reply: ${msg.method} id=${msg.id} result=${JSON.stringify(result)?.slice(0,100)}`);
                    if (this._ws?.readyState === WebSocket.OPEN)
                        this._ws.send(JSON.stringify({ id: msg.id, result }));
                })
                .catch(err => {
                    log.error(`→ error: ${msg.method} id=${msg.id}: ${err.message}`, { err });
                    if (this._ws?.readyState === WebSocket.OPEN)
                        this._ws.send(JSON.stringify({ id: msg.id, error: err.message }));
                });
        }
    }

    _onClose() {
        this._stopPing();
        this._ws        = null;
        this._sessionId = null;
        log.info('connection closed');
    }

    // ─── Heartbeat ────────────────────────────────────────────────────────────

    _startPing() {
        if (!this._pingInterval) return;
        this._pingTimer = setInterval(() => {
            if (this._ws?.readyState === WebSocket.OPEN)
                this._ws.send(JSON.stringify({ method: 'session.ping', params: { ts: Date.now() } }));
        }, this._pingInterval);
    }

    _stopPing() {
        if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
    }
};