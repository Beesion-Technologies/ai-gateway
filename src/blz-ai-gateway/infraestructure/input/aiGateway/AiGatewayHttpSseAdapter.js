// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AiGatewayHttpSseAdapter');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const https = require('https');
const TransportSecurity = require('../TransportSecurity.js');
const http = require('http');
const SafeServer = require('../SafeServer.js');
const AiGatewayDispatcher = require('./AiGatewayDispatcher');
const IdentityResolver = require('../../../application/helper/IdentityResolver.js');
const RequestContext = require('../../../application/helper/RequestContext.js');
const CallerCredentials = require('../../../application/helper/CallerCredentials.js');

// POST bodies carry the full A2A task, including any attached file (base64
// image/PDF/etc. — see AiExecutionService._toContentBlock). Node's raw
// http.createServer has no body-size limit of its own, so without this the
// only ceiling is process memory. 10MB comfortably covers a typical
// attachment while still bounding worst-case memory use per request.
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * AiGatewayHttpSseAdapter — HTTP + SSE transport adapter for AiGateway.
 *
 * Exposes all AiGateway methods via JSON-RPC over SSE.
 * Suitable for clients using AiGatewayClientHttpSse.
 *
 * Each client opens GET /sse to receive a persistent channel.
 * The server sends the POST endpoint as the first 'endpoint' event.
 * Clients POST JSON-RPC messages; responses are pushed back over SSE.
 *
 * Endpoints:
 *   GET  {prefix}/sse    — opens SSE channel
 *   POST {prefix}/rpc    — JSON-RPC (sessionId required as query param)
 *   GET  {prefix}/status — gateway status
 */
module.exports = class AiGatewayHttpSseAdapter {

    /**
     * @param {object} opts
     * @param {object} opts.aiGateway
     * @param {number} [opts.port=5002]
     * @param {string} [opts.host='0.0.0.0']
     * @param {string} [opts.pathPrefix='']
     * @param {string} [opts.swaggerSpecPath]   - Absolute path to httpsse.openapi.yaml. Defaults to <__dirname>/httpsse.openapi.yaml.
     * @param {boolean} [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
     * @param {string[]} [opts.trustedServiceUsernames=[]] - Usernames of registered service
     *                                              connections (e.g. agentServer connections)
     *                                              allowed to declare a roles override.
     */
    constructor({ aiGateway, port = 5002, host = '0.0.0.0', pathPrefix = '', authenticationService = null, sessionService = null, swaggerSpecPath, swaggerEnabled = true, trustedServiceUsernames = [], networkGuard = null, tls = null }) {
        this._networkGuard          = networkGuard;
        this._tls                   = tls;
        this._dispatcher            = new AiGatewayDispatcher(aiGateway);
        this._aiGateway             = aiGateway;
        this._port                  = port;
        this._host                  = host;
        this._prefix                = (pathPrefix || '').replace(/\/+$/, '');
        this._authenticationService = authenticationService;
        this._sessionService        = sessionService;
        this._swaggerEnabled        = swaggerEnabled;
        this._swaggerSpecPath       = swaggerSpecPath || path.join(__dirname, 'httpsse.openapi.yaml');
        this._httpServer            = null;
        this._sessions              = new Map();   // SSE sessions
        this._identityResolver      = new IdentityResolver();
        this._trustedServiceUsernames = trustedServiceUsernames;
    }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async start() {
        this._httpServer = this._tls
            ? https.createServer(this._tls, SafeServer.request((req, res, url) => this._handleRequest(req, res, url)))
            : http.createServer(SafeServer.request((req, res, url) => this._handleRequest(req, res, url)));
        SafeServer.setTimeouts(this._httpServer);
        await new Promise((resolve, reject) => {
            // listen() never passes an error to its callback (that is the "listening" listener):
            // a bind failure (EADDRINUSE, EACCES) arrives as an "error" event, which would
            // otherwise be unhandled and crash the process instead of rejecting start().
            this._httpServer.once('error', reject);
            this._httpServer.listen(this._port, this._host, () => { this._httpServer.off('error', reject); resolve(); });
        });
        this._stopHeartbeat = SafeServer.heartbeat(() => [...this._sessions.values()].map(s => s.res));
        log.info(`listening on http://${this._host}:${this._port}${this._prefix || '/'}`);
    }

    async stop() {
        this._stopHeartbeat?.();
        for (const { res } of this._sessions.values()) { try { res.end(); } catch (_) { } }
        this._sessions.clear();
        if (!this._httpServer) return;
        await SafeServer.closeHttp(this._httpServer);
        this._httpServer = null;
    }

    // ─── Request handler ───────────────────────────────────────────────────────

    async _handleRequest(req, res, url) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

        const path = url.pathname;
        const p = this._prefix;

        try {
            // ── SSE channel ───────────────────────────────────────────────────
            if (req.method === 'GET' && path === `${p}/sse`) {
                const authResult = await this._authenticateRequest(req);
                if (!authResult.valid) { this._json(res, authResult.status ?? 401, { error: authResult.reason, ...(authResult.code ? { code: authResult.code } : {}) }); return; }

                const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                // Gone while it was being authenticated: its "close" already happened, nothing would remove the session.
                if (req.socket.destroyed) return;
                res.setTimeout(0);
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                    'X-Session-Id': sessionId
                });
                res.flushHeaders();
                this._sessions.set(sessionId, { res, authResult, bearer: CallerCredentials.bearerFromHeaders(req.headers) });
                res.on('close', () => this._sessions.delete(sessionId));
                this._sseEvent(res, 'endpoint', `${p}/rpc?sessionId=${sessionId}`);
                return;
            }

            // ── RPC POST ──────────────────────────────────────────────────────
            if (req.method === 'POST' && path === `${p}/rpc`) {
                const authResult = await this._authenticateRequest(req);
                if (!authResult.valid) { this._json(res, authResult.status ?? 401, { error: authResult.reason, ...(authResult.code ? { code: authResult.code } : {}) }); return; }

                const sessionId = url.searchParams.get('sessionId');
                const sseSession = sessionId ? this._sessions.get(sessionId) : null;
                if (!sseSession) { this._json(res, 400, { error: 'No active SSE session. Connect to GET /sse first.' }); return; }

                let msg;
                try { msg = await this._readJson(req); }
                catch (err) {
                    const tooLarge = err?.message === 'PayloadTooLarge';
                    this._json(res, tooLarge ? 413 : 400, { error: tooLarge ? `Request body exceeds the ${MAX_BODY_BYTES / (1024 * 1024)}MB limit` : 'Invalid JSON' });
                    return;
                }

                const correlationId = RequestContext.correlationIdFrom(req.headers[RequestContext.HEADER]);
                res.writeHead(202, { 'X-Request-Id': correlationId }); res.end();

                const metadata = this._extractMetadata(sseSession.authResult, sessionId, msg.metadata?.rolesOverride, req,
                    this._callBearer(sseSession, authResult, req));
                const response = await this._dispatcher.handle(msg, metadata, { transport: 'httpsse', correlationId });
                this._sseEvent(sseSession.res, 'message', JSON.stringify(response));
                return;
            }

            // ── User info ─────────────────────────────────────────────────────────
            if (req.method === 'GET' && path === `${p}/me`) {
                const authResult = await this._authenticateRequest(req);
                if (!authResult.valid) { this._json(res, authResult.status ?? 401, { error: authResult.reason, ...(authResult.code ? { code: authResult.code } : {}) }); return; }
                this._json(res, 200, this._extractMetadata(authResult, null, null, req)); return;
            }

            // ── Status ────────────────────────────────────────────────────────
            if (req.method === 'GET' && path === `${p}/status`) {
                this._json(res, 200, await this._aiGateway.getStatus?.() || { status: 'ok' }); return;
            }

            // ── Sessions — active GatewayClient connections ───────────────────
            if (req.method === 'GET' && path === `${p}/sessions`) {
                const sessions = this._sessionService
                    ? await this._sessionService.listSessions()
                    : [];
                this._json(res, 200, sessions); return;
            }

            // ── Swagger UI ────────────────────────────────────────────────────
            if (req.method === 'GET' && path === '/swagger.json') {
                this._serveSwaggerJson(res); return;
            }
            if (req.method === 'GET' && path === '/swagger') {
                this._serveSwaggerUi(res); return;
            }

            this._json(res, 404, { error: 'Not Found' });

        } catch (err) {
            log.error(`error: ${err.message}`, { err });
            if (!res.headersSent) this._json(res, 500, { error: err.message });
        }
    }

    // ─── Auth A ────────────────────────────────────────────────────────────────

    /**
     * Builds a metadata object from the authentication result.
     * Shape: { origin, connection, hopCount, taskId }.
     *
     * @param {object} [authResult={}]
     * @param {string} [sessionId=null] - SSE session id, if a channel is already open.
     * @param {object} [rolesOverride=null] - { roles, username } declared by the caller —
     *                                        only honored for trusted service connections.
     * @param {object} [req=null] - The request this call arrived on, for _extractHostInfo().
     * @param {string} [transportBearer=null] - Caller's bearer for this call (see _callBearer()).
     * @returns {object} metadata
     */
    _extractMetadata(authResult = {}, sessionId = null, rolesOverride = null, req = null, transportBearer = null) {
        const principal = authResult?.principal ?? {};
        return this._identityResolver.resolve({
            principal, sessionId, rolesOverride,
            trustedServiceUsernames: this._trustedServiceUsernames,
            hostInfo: this._extractHostInfo(req),
            transportBearer
        });
    }

    /**
     * The caller's bearer for one POST /rpc call (forwarded only by connections
     * with `propagateAuth`, see CallerCredentials). Every POST is authenticated
     * on its own, so its bearer is preferred — a client that refreshed its token
     * doesn't have to reopen the SSE channel — but only while it authenticates
     * the same user the session's identity comes from (GET /sse); otherwise the
     * session's own bearer, so token and identity never belong to different users.
     *
     * @param {object} sseSession     - { authResult, bearer } of the GET /sse request.
     * @param {object} postAuthResult - authResult of this POST /rpc request.
     * @param {object} req            - this POST /rpc request.
     * @returns {string|null}
     * @private
     */
    _callBearer(sseSession, postAuthResult, req) {
        const postBearer = CallerCredentials.bearerFromHeaders(req.headers);
        const userOf = (p = {}) => p.preferred_username ?? p.username ?? p.sub ?? null;
        const sameUser = userOf(postAuthResult?.principal) === userOf(sseSession.authResult?.principal);
        return (postBearer && sameUser) ? postBearer : (sseSession.bearer ?? null);
    }

    /**
     * Network origin of the request this RPC call arrived on — audit-only.
     * Same shape/reasoning as
     * AiGatewayWebSocketAdapter._extractHostInfo(). For POST /rpc, this is
     * the per-call request, not the GET /sse request that opened the
     * session — more accurate if a client ever proxies /rpc separately.
     *
     * @param {object} [req]
     * @returns {object|null}
     */
    _extractHostInfo(req) {
        if (!req) return { protocol: 'httpSse', remoteIp: null, remotePort: null, podId: process.env.HOSTNAME ?? 'local' };
        const remoteIp = TransportSecurity.clientIp(this._networkGuard, req.socket?.remoteAddress, req.headers);
        const info = {
            protocol: 'httpSse',
            remoteIp,
            remotePort: req.socket?.remotePort ?? null,
            podId: process.env.HOSTNAME ?? 'local'
        };
        const clientCert = this._tls ? TransportSecurity.clientCert(req.socket) : null;
        if (clientCert) info.clientCert = clientCert;
        return info;
    }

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

    // ─── Swagger ────────────────────────────────────────────────────────────────

    /**
     * GET /swagger.json — serves the OpenAPI spec as JSON (no auth required).
     */
    _serveSwaggerJson(res) {
        if (!this._swaggerEnabled) { this._json(res, 404, { error: 'Not Found' }); return; }
        try {
            const spec = SafeServer.spec(this._swaggerSpecPath);
            const body = JSON.stringify(spec);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
            res.end(body);
        } catch (err) {
            this._json(res, 500, { error: `Cannot load spec: ${err.message}` });
        }
    }

    /**
     * GET /swagger — serves Swagger UI (no auth required).
     */
    _serveSwaggerUi(res) {
        if (!this._swaggerEnabled) { this._json(res, 404, { error: 'Not Found' }); return; }
        const cdnBase = 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14';
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>AiGateway SSE — API Docs</title>
  <link rel="stylesheet" href="${cdnBase}/swagger-ui.min.css"/>
  <style>
    body { margin: 0; }
    #swagger-ui .topbar { background: #1b1b2f; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${cdnBase}/swagger-ui-bundle.min.js"></script>
  <script src="${cdnBase}/swagger-ui-standalone-preset.min.js"></script>
  <script>
    window.onload = () => {
      SwaggerUIBundle({
        url: '/swagger.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        plugins: [SwaggerUIBundle.plugins.DownloadUrl],
        layout: 'StandaloneLayout',
        tryItOutEnabled: true,
        persistAuthorization: true,
      });
    };
  </script>
</body>
</html>`;
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(html) });
        res.end(html);
    }

    // ─── Utilities ─────────────────────────────────────────────────────────────

    _sseEvent(res, event, data) {
        try { res.write(`event: ${event}\ndata: ${data}\n\n`); } catch (_) { }
    }

    _readJson(req) {
        return new Promise((resolve, reject) => {
            const c = [];
            let size = 0;
            req.on('data', d => {
                size += d.length;
                if (size > MAX_BODY_BYTES) {
                    req.destroy();
                    reject(new Error('PayloadTooLarge'));
                    return;
                }
                c.push(d);
            });
            req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString())); } catch { reject(new Error('InvalidJson')); } });
            req.on('error', reject);
        });
    }

    _json(res, status, body) {
        const p = JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
        res.end(p);
    }
};