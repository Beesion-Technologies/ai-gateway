// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentServerHttpSseAdapter');
const path                  = require('path');
const yaml                  = require('js-yaml');   // npm i js-yaml
const http                  = require('http');
const SafeServer = require('../SafeServer.js');
const AgentServerDispatcher = require('./AgentServerDispatcher');

// POST bodies carry the full A2A task, including any attached file (base64
// image/PDF/etc. — see AiExecutionService._toContentBlock). Node's raw
// http.createServer has no body-size limit of its own, so without this the
// only ceiling is process memory. 10MB comfortably covers a typical
// attachment while still bounding worst-case memory use per request.
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * AgentServerHttpSseAdapter — HTTP + SSE transport adapter for any IAgentServer.
 *
 * Each client opens a persistent SSE channel (GET /sse) to receive responses.
 * The server sends the POST endpoint as the first 'endpoint' event.
 * Clients then POST JSON-RPC messages; responses are pushed back over SSE.
 * Suitable for clients using AgentHttpSseClient.
 *
 * Auth A — protecting THIS agent server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated on every GET /sse and POST /rpc request.
 *   Returns HTTP 401 if invalid.
 *
 * Endpoints:
 *   GET  {prefix}/sse      — opens SSE channel, server sends 'endpoint' event
 *   POST {prefix}/rpc      — JSON-RPC messages (sessionId required as query param)
 *   GET  {prefix}/status   — service status
 *
 *   GET  /swagger          — Swagger UI (no auth required)
 *   GET  /swagger.json     — OpenAPI 3.0 spec (no auth required)
 */
module.exports = class AgentServerHttpSseAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.agentServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.pathPrefix='']
   * @param {string} [opts.swaggerSpecPath]      - Absolute path to httpsse.openapi.yaml. Defaults to <__dirname>/httpsse.openapi.yaml.
   * @param {boolean} [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ agentServer, port = 3000, host = '0.0.0.0', pathPrefix = '', swaggerSpecPath, swaggerEnabled = true }) {
    this._dispatcher  = new AgentServerDispatcher(agentServer);
    this._agentServer = agentServer;
    this._port        = port;
    this._host        = host;
    this._prefix      = (pathPrefix || '').replace(/\/+$/, '');
    this._swaggerEnabled  = swaggerEnabled;
    this._swaggerSpecPath = swaggerSpecPath || path.join(__dirname, 'httpsse.openapi.yaml');
    this._httpServer  = null;
    this._sessions    = new Map();   // sessionId → res (SSE response stream)
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._httpServer = http.createServer(SafeServer.request((req, res, url) => this._handleRequest(req, res, url)));
    SafeServer.setTimeouts(this._httpServer);
    await new Promise((resolve, reject) => {
      // listen() never passes an error to its callback (that is the "listening" listener):
      // a bind failure (EADDRINUSE, EACCES) arrives as an "error" event, which would
      // otherwise be unhandled and crash the process instead of rejecting start().
      this._httpServer.once('error', reject);
      this._httpServer.listen(this._port, this._host, () => { this._httpServer.off('error', reject); resolve(); });
    });
    this._stopHeartbeat = SafeServer.heartbeat(() => this._sessions.values());
    log.info(`listening on http://${this._host}:${this._port}${this._prefix || '/'}`);
  }

  async stop() {
    this._stopHeartbeat?.();
    // Close all open SSE streams gracefully
    for (const res of this._sessions.values()) {
      try { res.end(); } catch (_) {}
    }
    this._sessions.clear();
    if (!this._httpServer) return;
    await SafeServer.closeHttp(this._httpServer);
    this._httpServer = null;
  }

  // ─── Request handler ───────────────────────────────────────────────────────

  async _handleRequest(req, res, url) {
    res.setHeader('Access-Control-Allow-Origin',   '*');
    res.setHeader('Access-Control-Allow-Headers',  'Content-Type, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const path = url.pathname;
    const p    = this._prefix;

    try {

      // ── SSE — client opens persistent channel ─────────────────────────────
      if (req.method === 'GET' && path === `${p}/sse`) {

        const authResult = await this._authenticate(req.headers);
        if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

        const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        // Gone while it was being authenticated: its "close" already happened, nothing would remove the session.
        if (req.socket.destroyed) return;
        res.setTimeout(0);
        res.writeHead(200, {
          'Content-Type':  'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection':    'keep-alive',
          'X-Session-Id':  sessionId
        });
        res.flushHeaders();

        this._sessions.set(sessionId, res);
        res.on('close', () => this._sessions.delete(sessionId));

        // Tell the client where to POST its requests
        const postUrl = `${p}/rpc?sessionId=${sessionId}`;
        this._sseEvent(res, 'endpoint', postUrl);
        return;
      }

      // ── RPC POST — client sends JSON-RPC, response pushed over SSE ────────
      if (req.method === 'POST' && path === `${p}/rpc`) {

        const authResult = await this._authenticate(req.headers);
        if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

        const sessionId = url.searchParams.get('sessionId');
        const sseRes    = sessionId ? this._sessions.get(sessionId) : null;

        if (!sseRes) {
          this._json(res, 400, { error: 'No active SSE session. Connect to GET /sse first.' });
          return;
        }

        let msg;
        try { msg = await this._readJson(req); }
        catch (err) {
          const tooLarge = err?.message === 'PayloadTooLarge';
          this._json(res, tooLarge ? 413 : 400, { error: tooLarge ? `Request body exceeds the ${MAX_BODY_BYTES / (1024 * 1024)}MB limit` : 'Invalid JSON' });
          return;
        }

        // Acknowledge the POST immediately — response goes over SSE
        res.writeHead(202); res.end();

        // Dispatch and push the response as an SSE message event
        const response = await this._dispatcher.handle(msg);
        this._sseEvent(sseRes, 'message', JSON.stringify(response));
        return;
      }

      // ── Status ────────────────────────────────────────────────────────────
      if (req.method === 'GET' && path === `${p}/status`) {
        this._json(res, 200, await this._agentServer.getStatus?.() || { status: 'ok' }); return;
      }

      // ── Swagger UI ────────────────────────────────────────────────────────
      if (req.method === 'GET' && path === '/swagger.json') { this._serveSwaggerJson(res); return; }
      if (req.method === 'GET' && path === '/swagger')      { this._serveSwaggerUi(res); return; }

      this._json(res, 404, { error: 'Not Found' });

    } catch (err) {
      log.error(`error: ${err.message}`, { err });
      if (!res.headersSent) this._json(res, 500, { error: err.message });
    }
  }


  // ─── Auth A ────────────────────────────────────────────────────────────────

  /**
   * Delegates authentication to the gateway's AuthenticationService.
   * McpGateway / AgentGateway receive AuthenticationService via constructor
   * and expose authenticate(headers) — adapters never hold a direct reference.
   *
   * Falls back to { valid: true } (open access) if the gateway exposes
   * no authenticate() method — e.g. in tests using a plain server stub.
   */
  async _authenticate(headers) {
    const server = this._mcpServer ?? this._agentServer;
    if (typeof server?.authenticate === 'function') {
      return server.authenticate(headers);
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
  <title>AgentServer SSE — API Docs</title>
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
    try {
      res.write(`event: ${event}\ndata: ${data}\n\n`);
    } catch (_) {}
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
      req.on('end',   () => { try { resolve(JSON.parse(Buffer.concat(c).toString())); } catch { reject(new Error('InvalidJson')); } });
      req.on('error', reject);
    });
  }

  _json(res, status, body) {
    const p = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }
};