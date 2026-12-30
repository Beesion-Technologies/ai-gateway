// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpServerHttpSseAdapter');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const http = require('http');
const SafeServer = require('../SafeServer.js');
const { Server }             = require('@modelcontextprotocol/sdk/server/index.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  CompleteRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');

const usernameOf = (principal) => principal?.preferred_username ?? principal?.username ?? principal?.sub ?? null;

/**
 * McpServerHttpSseAdapter — HTTP + SSE transport adapter for McpRestServer.
 *
 * Maintains a persistent SSE channel per client. The client opens GET /mcp
 * to receive server-pushed events, then sends JSON-RPC via POST /mcp.
 * Suitable for clients using McpHttpSseClient.
 *
 * Auth A — protecting THIS MCP server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated on every GET /mcp (SSE open) and POST /mcp request.
 *   Returns HTTP 401 if invalid, 403 if the session was opened by another user.
 *   The principal of each POST goes to the mcpServer methods as `{ principal, headers }`.
 *
 * Endpoints:
 *   GET    {base}/mcp        — opens SSE channel
 *   POST   {base}/mcp        — JSON-RPC messages
 *   GET    {base}/status     — service status
 *
 *   GET    /swagger          — Swagger UI (no auth required)
 *   GET    /swagger.json     — OpenAPI 3.0 spec (no auth required)
 */
module.exports = class McpServerHttpSseAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.mcpServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.baseUrl='']
   * @param {string} [opts.name='mcp-server']
   * @param {string} [opts.version='1.0.0']
   * @param {string} [opts.swaggerSpecPath]      - Absolute path to httpsse.openapi.yaml. Defaults to <__dirname>/httpsse.openapi.yaml.
   * @param {boolean} [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ mcpServer, port = 3000, host = '0.0.0.0', baseUrl = '', name = 'mcp-server', version = '1.0.0', swaggerSpecPath, swaggerEnabled = true }) {
    this._mcpServer      = mcpServer;
    this._port           = port;
    this._host           = host;
    this._base           = (baseUrl || '').replace(/\/+$/, '');
    this._name           = name;
    this._version        = version;
    this._swaggerEnabled  = swaggerEnabled;
    this._swaggerSpecPath = swaggerSpecPath || path.join(__dirname, 'httpsse.openapi.yaml');
    this._httpServer     = null;
    this._sessions       = new Map();       // sessionId → SSEServerTransport
    this._sessionHeaders = new Map();       // sessionId → incoming HTTP headers
    this._sessionOwners  = new Map();       // sessionId → username that opened it (null: no principal)
    this._channels       = new Set();       // open SSE responses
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
    this._stopHeartbeat = SafeServer.heartbeat(() => this._channels);
    log.info(`${this._name} v${this._version} listening on ${this._host}:${this._port}${this._base || '/'}`);
  }

  async stop() {
    this._stopHeartbeat?.();
    for (const t of this._sessions.values()) await t.close().catch(() => {});
    this._sessions.clear();
    this._sessionHeaders.clear();
    this._sessionOwners.clear();
    await SafeServer.closeHttp(this._httpServer);
  }

  // ─── Request handler ───────────────────────────────────────────────────────

  async _handleRequest(req, res, url) {
    res.setHeader('Access-Control-Allow-Origin',   '*');
    res.setHeader('Access-Control-Allow-Headers',  'Content-Type, Authorization, Mcp-Session-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }


    try {

      // ── SSE — GET opens the channel ───────────────────────────────────────
      if (req.method === 'GET' && url.pathname === `${this._base}/mcp`) {

        const authResult = await this._authenticate(req.headers);
        if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

        // Gone while it was being authenticated: its "close" already happened, nothing would remove the session.
        if (req.socket.destroyed) return;
        res.setTimeout(0);
        const transport = new SSEServerTransport(`${this._base}/mcp`, res);
        const sessionId = transport.sessionId;

        // Capture headers at SSE-open time so callTool can forward them (Auth B)
        this._sessionHeaders.set(sessionId, req.headers);
        this._sessionOwners.set(sessionId, usernameOf(authResult.principal));
        this._sessions.set(sessionId, transport);
        this._channels.add(res);

        res.on('close', () => {
          this._sessions.delete(sessionId);
          this._channels.delete(res);
          this._sessionHeaders.delete(sessionId);
          this._sessionOwners.delete(sessionId);
        });

        const server = this._buildSdkServer(sessionId);
        await server.connect(transport);
        return;
      }

      // ── POST — client sends JSON-RPC ──────────────────────────────────────
      if (req.method === 'POST' && url.pathname === `${this._base}/mcp`) {

        const authResult = await this._authenticate(req.headers);
        if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

        // Route to the correct session via ?sessionId=<uuid> (SDK appends this)
        // Fall back to the caller's last open session only for legacy clients that omit it
        const owner = usernameOf(authResult.principal);
        const sessionId = url.searchParams.get('sessionId')
          ?? [...this._sessions.keys()].filter(id => this._sessionOwners.get(id) === owner).at(-1);
        const transport = this._sessions.get(sessionId);

        if (!transport) {
          this._json(res, 400, { error: 'No active SSE session. Connect to GET /mcp first.' });
          return;
        }

        // Answers go out on the session's channel: only the user who opened it may post to it.
        if (this._sessionOwners.get(sessionId) !== owner) {
          this._json(res, 403, { error: 'This SSE session belongs to another user' });
          return;
        }

        // The SDK hands req.auth to the request handlers as extra.authInfo
        req.auth = { principal: authResult.principal };
        await transport.handlePostMessage(req, res);
        return;
      }

      // ── Status ────────────────────────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === `${this._base}/status`) {
        this._json(res, 200, await this._mcpServer.getStatus()); return;
      }

      // ── Swagger UI ────────────────────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/swagger.json') { this._serveSwaggerJson(res); return; }
      if (req.method === 'GET' && url.pathname === '/swagger')      { this._serveSwaggerUi(res); return; }

      this._json(res, 404, { error: 'Not Found' });

    } catch (err) {
      log.error(`error: ${err.message}`, { err });
      if (!res.headersSent) this._json(res, 500, { error: err.message });
    }
  }

  // ─── SDK server builder ────────────────────────────────────────────────────

  _buildSdkServer(sessionId) {
    const server = new Server(
      { name: this._name, version: this._version },
      {
        capabilities: {
          tools:       { listChanged: true },
          resources:   { subscribe: true, listChanged: true },
          prompts:     { listChanged: true },
          logging:     {},
          completions: {}
        }
      }
    );

    // Retrieve headers captured when this SSE session opened (for Auth B)
    const getHeaders = () => this._sessionHeaders.get(sessionId) || {};
    const caller = (extra) => ({ principal: extra?.authInfo?.principal, headers: getHeaders() });

    server.setRequestHandler(ListToolsRequestSchema,             async (r, extra) => this._mcpServer.listTools(r.params, caller(extra)));
    server.setRequestHandler(ListResourcesRequestSchema,         async (r, extra) => this._mcpServer.listResources(r.params, caller(extra)));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async (r, extra) => this._mcpServer.listResourceTemplates(r.params, caller(extra)));
    server.setRequestHandler(ReadResourceRequestSchema,          async (r, extra) => this._mcpServer.readResource(r.params, caller(extra)));
    server.setRequestHandler(SubscribeRequestSchema,             async (r, extra) => this._mcpServer.subscribeResource(r.params, caller(extra)));
    server.setRequestHandler(UnsubscribeRequestSchema,           async (r, extra) => this._mcpServer.unsubscribeResource(r.params, caller(extra)));
    server.setRequestHandler(ListPromptsRequestSchema,           async (r, extra) => this._mcpServer.listPrompts(r.params, caller(extra)));
    server.setRequestHandler(GetPromptRequestSchema,             async (r, extra) => this._mcpServer.getPrompt(r.params, caller(extra)));
    server.setRequestHandler(CompleteRequestSchema,              async (r, extra) => this._mcpServer.complete(r.params, caller(extra)));

    server.setRequestHandler(CallToolRequestSchema, async (r, extra) =>
      this._mcpServer.callTool(r.params, caller(extra))
    );

    return server;
  }


  // ─── Auth A ────────────────────────────────────────────────────────────────

  /**
   * Delegates authentication to mcpServer.authenticate(headers).
   * Falls back to { valid: true } if not implemented (e.g. in tests).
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
  <title>McpServer SSE — API Docs</title>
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

  _json(res, status, body) {
    const p = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }
};