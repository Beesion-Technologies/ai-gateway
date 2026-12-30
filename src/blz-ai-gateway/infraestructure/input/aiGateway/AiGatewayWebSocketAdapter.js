// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AiGatewayWebSocketAdapter');
const path   = require('path');
const yaml   = require('js-yaml');   // npm i js-yaml
const https = require('https');
const SafeServer = require('../SafeServer.js');
const TransportSecurity = require('../TransportSecurity.js');
const http   = require('http');
const { randomUUID } = require('crypto');
const { WebSocketServer } = require('ws');
const AiGatewayDispatcher = require('./AiGatewayDispatcher');
const IdentityResolver = require('../../../application/helper/IdentityResolver.js');
const CallerCredentials = require('../../../application/helper/CallerCredentials.js');

/**
 * AiGatewayWebSocketAdapter — WebSocket transport adapter for AiGateway.
 *
 * Exposes all AiGateway methods via JSON-RPC over WebSocket.
 * Suitable for clients using AiGatewayClientWebSocket.
 *
 * Endpoints:
 *   WS  {prefix}/            — WebSocket channel
 *   WS  {prefix}/sessions    — WebSocket channel for GatewayClient session registration
 *   GET {prefix}/status      — gateway status (plain HTTP)
 *   GET /asyncapi            — AsyncAPI docs UI (no auth required)
 *   GET /asyncapi.json       — AsyncAPI 3.0 spec (no auth required)
 */
module.exports = class AiGatewayWebSocketAdapter {

    /**
     * @param {object} opts
     * @param {object} opts.aiGateway
     * @param {number} [opts.port=5003]
     * @param {string} [opts.host='0.0.0.0']
     * @param {string} [opts.pathPrefix='']
     * @param {number} [opts.timeout=120000]
     * @param {object} [opts.authenticationService=null]
     * @param {string[]} [opts.trustedServiceUsernames=[]] - Usernames of registered service
     *                                              connections (e.g. agentServer connections)
     *                                              allowed to declare a roles override.
     * @param {string} [opts.asyncapiSpecPath]      - Absolute path to asyncapi.yaml. Defaults to <__dirname>/asyncapi.yaml.
     * @param {boolean} [opts.asyncapiEnabled=true] - Set false to disable /asyncapi and /asyncapi.json.
     */
    constructor({ aiGateway, port = 5003, host = '0.0.0.0', pathPrefix = '', timeout = 120000, authenticationService = null, sessionService = null, trustedServiceUsernames = [], asyncapiSpecPath, asyncapiEnabled = true, networkGuard = null, tls = null }) {
        this._networkGuard           = networkGuard;
        this._tls                    = tls;
        this._dispatcher             = new AiGatewayDispatcher(aiGateway);
        this._aiGateway              = aiGateway;
        this._port                   = port;
        this._host                   = host;
        this._prefix                 = (pathPrefix || '').replace(/\/+$/, '');
        this._timeout                = timeout;
        this._authenticationService  = authenticationService;
        this._sessionService         = sessionService;
        this._asyncapiEnabled        = asyncapiEnabled;
        this._asyncapiSpecPath       = asyncapiSpecPath || path.join(__dirname, 'asyncapi.yaml');
        this._httpServer = null;
        this._wss        = null;
        this._identityResolver = new IdentityResolver();
        this._trustedServiceUsernames = trustedServiceUsernames;
    }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async start() {
        this._httpServer = this._tls
            ? https.createServer(this._tls, SafeServer.request((req, res, url) => this._handleHttp(req, res, url)))
            : http.createServer(SafeServer.request((req, res, url) => this._handleHttp(req, res, url)));
        this._wss        = new WebSocketServer({ noServer: true, maxPayload: SafeServer.MAX_MESSAGE_BYTES });
        this._stopKeepAlive = SafeServer.keepAlive(this._wss);

        this._wss.on('connection', (ws, req) => {
            if (ws._isSession) this._handleSessionConnection(ws, req);
            else               this._handleConnection(ws, req);
        });

        this._httpServer.on('upgrade', SafeServer.upgrade(async (req, socket, head, url) => {
            // ── /sessions — GatewayClient connections ─────────────────────────
            if (url.pathname === `${this._prefix}/sessions`) {
                const authResult = await this._authenticateRequest(req);
                if (!authResult.valid) {
                    const msg = authResult.reason || 'Unauthorized';
                    socket.write(`HTTP/1.1 ${authResult.status === 403 ? '403 Forbidden' : '401 Unauthorized'}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
                    socket.destroy(); return;
                }
                this._wss.handleUpgrade(req, socket, head, ws => {
                    ws._isSession  = true;
                    ws._authResult = authResult;
                    this._wss.emit('connection', ws, req);
                });
                return;
            }

            // ── / — AiGateway RPC clients ─────────────────────────────────────
            if (url.pathname !== `${this._prefix}/` && url.pathname !== this._prefix) {
                socket.destroy(); return;
            }

            const authResult = await this._authenticateRequest(req);
            if (!authResult.valid) {
                const msg = authResult.reason || 'Unauthorized';
                socket.write(`HTTP/1.1 ${authResult.status === 403 ? '403 Forbidden' : '401 Unauthorized'}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
                socket.destroy(); return;
            }

            this._wss.handleUpgrade(req, socket, head, ws => {
                ws._authResult = authResult;
                // Caller's bearer from the handshake — forwarded only by connections
                // with `propagateAuth` (see CallerCredentials). Lives as long as the
                // socket: a client that refreshes its token reconnects with it.
                ws._bearer = CallerCredentials.bearerFromHeaders(req.headers);
                this._wss.emit('connection', ws, req);
            });
        }));

        await new Promise((resolve, reject) => {
            // listen() never passes an error to its callback (that is the "listening" listener):
            // a bind failure (EADDRINUSE, EACCES) arrives as an "error" event, which would
            // otherwise be unhandled and crash the process instead of rejecting start().
            this._httpServer.once('error', reject);
            this._httpServer.listen(this._port, this._host, () => { this._httpServer.off('error', reject); resolve(); });
        });

        log.info(`WS  ws://${this._host}:${this._port}${this._prefix}/`);
        log.info(`OPS http://${this._host}:${this._port}${this._prefix}/status`);
    }

    async stop() {
        if (!this._wss) return;
        this._stopKeepAlive?.();
        await SafeServer.closeWebSockets(this._wss);
        await SafeServer.closeHttp(this._httpServer);
        this._wss        = null;
        this._httpServer = null;
    }

    // ─── WebSocket connection ──────────────────────────────────────────────────

    _handleConnection(ws, req) {
        const hostInfo = this._extractHostInfo(req);
        ws.on('message', SafeServer.listener(async (raw) => {
            const msg = SafeServer.message(raw);
            if (!msg) { ws.send(JSON.stringify({ id: null, error: 'Invalid JSON' })); return; }

            // Per-call timeout
            const tid = setTimeout(() => {
                if (ws.readyState === ws.OPEN)
                    ws.send(JSON.stringify({ id: msg.id, error: `Request timeout (${this._timeout}ms): ${msg.method}` }));
            }, this._timeout);

            const metadata = this._extractMetadata(ws._authResult, msg.metadata, hostInfo, ws._bearer);
            let response;
            try { response = await this._dispatcher.handle(msg, metadata, { transport: 'websocket' }); } finally { clearTimeout(tid); }
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(response));
        }));

        ws.on('error', err => log.error(`ws error: ${err.message}`, { err }));
    }

    // ─── Session connections (GatewayClient) ─────────────────────────────────

    async _handleSessionConnection(ws, req) {
        const sessionId  = randomUUID();
        // X-Forwarded-For only behind a trusted proxy (security.trustProxy): a client can't pick its own address.
        const sourceIp   = TransportSecurity.clientIp(this._networkGuard, req.socket?.remoteAddress, req.headers) ?? 'unknown';
        const sourcePort = req.socket?.remotePort ?? null;
        const targetIp   = req.socket?.localAddress ?? 'unknown';
        const principal  = ws._authResult?.principal ?? {};
        const username   = principal.preferred_username ?? principal.username ?? principal.sub ?? 'unknown';
        const roles      = this._extractRoles(principal);
        const podId      = process.env.HOSTNAME ?? 'local';
        const connectedAt = new Date().toISOString();

        // First message from client must be { method: 'session.register', params: { name } }
        // We wait briefly for it, then confirm with sessionId regardless
        let name = sessionId;

        const session = { sessionId, name, repository: null, solution: null, sourceIp, sourcePort, targetIp, username, roles, podId, connectedAt, ws };

        const registerHandler = SafeServer.listener(async (raw) => {
            clearTimeout(registerTimer);
            if (ws.readyState !== ws.OPEN) return; // gone before it registered: nothing would remove it
            try {
                const msg = JSON.parse(raw.toString());
                if (msg.method === 'session.register') {
                    if (msg.params?.name)       session.name       = msg.params.name;
                    if (msg.params?.repository) session.repository = msg.params.repository;
                    if (msg.params?.solution)   session.solution   = msg.params.solution;
                }
            } catch (_) {}
            ws.removeListener('message', registerHandler);

            // Persist session
            if (this._sessionService) await this._sessionService.saveSession(session);
            if (ws.readyState !== ws.OPEN) { await this._sessionService?.removeSession(sessionId); return; }

            // Confirm to client
            ws.send(JSON.stringify({ method: 'session.registered', params: { sessionId, name: session.name, username, roles } }));

            // Now wire normal message handling
            ws.on('message', (raw2) => this._handleSessionMessage(ws, raw2));

            log.info(`session registered: ${session.name} (${sessionId}) user=${username} src=${sourceIp}`);
        });

        ws.once('message', registerHandler);

        ws.on('close', SafeServer.listener(async () => {
            clearTimeout(registerTimer);
            if (this._sessionService) await this._sessionService.removeSession(sessionId);
            log.info(`session closed: ${sessionId}`);
        }));

        ws.on('error', err => log.error(`session error ${sessionId}: ${err.message}`, { err, sessionId }));

        // Give client 5s to send session.register, otherwise confirm with auto-name
        const registerTimer = setTimeout(() => { if (ws.listenerCount('message') > 0 && ws.listeners('message').includes(registerHandler)) ws.emit('message', '{}'); }, 5000);
    }

    _handleSessionMessage(ws, raw) {
        // Handles messages from GatewayClient after registration
        // Future: tools/list, tools/call forwarding
        const msg = SafeServer.message(raw);
        if (!msg) return;
        if (msg.method === 'session.ping') {
            ws.send(JSON.stringify({ method: 'session.pong', params: { ts: Date.now() } }));
        }
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Builds a metadata object from the authentication result.
     * Contains identity fields that are forwarded to every AiGateway method.
     * Shape: { origin, connection, hopCount, taskId }.
     *
     * JWT identity always wins over anything the client sends in msg.metadata —
     * the only client-supplied fields honored are sessionId (a connection id,
     * not a privilege) and rolesOverride, and the latter only for connections
     * in trustedServiceUsernames.
     *
     * @param {object} [authResult={}]
     * @param {object} [msgMetadata={}] - Raw metadata sent by the client on this call.
     * @param {object} [hostInfo=null]  - { remoteIp, remotePort, podId } — see _extractHostInfo().
     * @param {string} [transportBearer=null] - Bearer of the WebSocket handshake.
     * @returns {object} metadata
     */
    _extractMetadata(authResult = {}, msgMetadata = {}, hostInfo = null, transportBearer = null) {
        const principal = authResult?.principal ?? {};
        const sessionId = msgMetadata?.origin?.sessionId ?? msgMetadata?.sessionId ?? null;
        return this._identityResolver.resolve({
            principal, sessionId, hostInfo,
            rolesOverride: msgMetadata?.rolesOverride ?? null,
            trustedServiceUsernames: this._trustedServiceUsernames,
            transportBearer
        });
    }

    /**
     * Network origin of this WebSocket connection — audit-only
     * (`metadata.host`). `podId` identifies THIS
     * gateway instance/pod (same value `_handleSessionConnection` already
     * persists per session); `remoteIp`/`remotePort` identify the OTHER end
     * of the socket — whichever process (client, agent-server container,
     * etc.) opened it, not necessarily where a tool eventually executes
     * (e.g. an MCP call relayed over `websocket-reverse` executes wherever
     * the client's own spawned mcp-restserver process lives, not at this
     * connection's remote address).
     *
     * @param {object} [req] - Upgrade request (undefined if the caller has none).
     * @returns {object|null}
     */
    _extractHostInfo(req) {
        if (!req) return { protocol: 'websocket', remoteIp: null, remotePort: null, podId: process.env.HOSTNAME ?? 'local' };
        const remoteIp = TransportSecurity.clientIp(this._networkGuard, req.socket?.remoteAddress, req.headers);
        const info = {
            protocol: 'websocket',
            remoteIp,
            remotePort: req.socket?.remotePort ?? null,
            podId: process.env.HOSTNAME ?? 'local'
        };
        const clientCert = this._tls ? TransportSecurity.clientCert(req.socket) : null;
        if (clientCert) info.clientCert = clientCert;
        return info;
    }

    /**
     * Extracts business roles from the JWT principal — filters out
     * Keycloak internal roles (offline_access, uma_authorization, default-roles-*).
     */
    _extractRoles(principal) {
        const all = principal?.realm_access?.roles ?? [];
        return all.filter(r =>
            r !== 'offline_access' &&
            r !== 'uma_authorization' &&
            !r.startsWith('default-roles-')
        );
    }

    // ─── Auth A ────────────────────────────────────────────────────────────────

    /** IP allow-lists around authentication (TransportSecurity / NetworkGuard). */
    async _authenticateRequest(req) {
        return TransportSecurity.authenticate(this._networkGuard, (headers) => this._authenticate(headers), { socketAddress: req.socket?.remoteAddress, headers: req.headers });
    }

    async _authenticate(headers) {
        if (this._authenticationService) {
            return this._authenticationService.authenticate(headers);
        }
        return { valid: true };
    }

    // ─── HTTP ops ──────────────────────────────────────────────────────────────

    async _handleHttp(req, res, url) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

        if (req.method === 'GET' && url.pathname === `${this._prefix}/status`) {
            const p = JSON.stringify(await this._aiGateway.getStatus?.() || { status: 'ok' });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
            res.end(p); return;
        }

        if (req.method === 'GET' && url.pathname === `${this._prefix}/sessions`) {
            const sessions = this._sessionService
                ? await this._sessionService.listSessions()
                : [];
            const p = JSON.stringify(sessions);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
            res.end(p); return;
        }

        // ── AsyncAPI docs ────────────────────────────────────────────────────
        if (req.method === 'GET' && url.pathname === '/asyncapi.json') { this._serveAsyncApiJson(res); return; }
        if (req.method === 'GET' && url.pathname === '/asyncapi')      { this._serveAsyncApiUi(res); return; }

        const p = JSON.stringify({ error: 'Not Found' });
        res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
        res.end(p);
    }

    // ─── AsyncAPI ──────────────────────────────────────────────────────────────

    /**
     * GET /asyncapi.json — serves the AsyncAPI 3.0 spec as JSON (no auth required).
     */
    _serveAsyncApiJson(res) {
        if (!this._asyncapiEnabled) {
            const p = JSON.stringify({ error: 'Not Found' });
            res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
            res.end(p); return;
        }
        try {
            const spec = SafeServer.spec(this._asyncapiSpecPath);
            const body = JSON.stringify(spec);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
            res.end(body);
        } catch (err) {
            const p = JSON.stringify({ error: `Cannot load spec: ${err.message}` });
            res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
            res.end(p);
        }
    }

    /**
     * GET /asyncapi — serves the AsyncAPI docs UI (no auth required), rendered
     * client-side via @asyncapi/react-component from a CDN — same pattern as the
     * Swagger UI served by the HTTP/SSE adapters.
     */
    _serveAsyncApiUi(res) {
        if (!this._asyncapiEnabled) {
            const p = JSON.stringify({ error: 'Not Found' });
            res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
            res.end(p); return;
        }
        const cdnBase = 'https://unpkg.com/@asyncapi/react-component@1.0.0-next.54/browser';
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>AiGateway WebSocket — AsyncAPI Docs</title>
  <link rel="stylesheet" href="${cdnBase}/standalone/index.css"/>
  <style>body { margin: 0; }</style>
</head>
<body>
  <div id="asyncapi"></div>
  <script src="${cdnBase}/standalone/index.js"></script>
  <script>
    AsyncApiStandalone.render({
      schema: { url: '/asyncapi.json', options: { showErrors: true } },
      config: { show: { sidebar: true }, sidebar: { showServers: 'byDefault', showOperations: 'byDefault' } },
    }, document.getElementById('asyncapi'));
  </script>
</body>
</html>`;
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(html) });
        res.end(html);
    }
};