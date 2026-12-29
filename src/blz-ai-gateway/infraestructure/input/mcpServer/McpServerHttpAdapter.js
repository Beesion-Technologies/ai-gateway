// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpServerHttpAdapter');
const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const http = require('http');

/**
 * McpServerHttpAdapter — plain HTTP/REST transport adapter for McpRestServer.
 *
 * Handles stateless JSON-RPC 2.0 over POST. Each request is independent —
 * no persistent connection is maintained. Suitable for clients using
 * McpHttpClient (stateless REST transport).
 *
 * Auth A — protecting THIS MCP server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated on every POST /mcp request.
 *   Returns HTTP 401 if invalid.
 *
 * Endpoints:
 *   POST   {base}/mcp        — JSON-RPC MCP endpoint
 *   GET    {base}/status     — service status
 *
 *   GET    /swagger          — Swagger UI (no auth required)
 *   GET    /swagger.json     — OpenAPI 3.0 spec (no auth required)
 */
module.exports = class McpServerHttpAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.mcpServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.baseUrl='']
   * @param {string} [opts.name='mcp-server']
   * @param {string} [opts.version='1.0.0']
   * @param {string} [opts.swaggerSpecPath]      - Absolute path to http.openapi.yaml. Defaults to <__dirname>/http.openapi.yaml.
   * @param {boolean} [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ mcpServer, port = 3000, host = '0.0.0.0', baseUrl = '', name = 'mcp-server', version = '1.0.0', swaggerSpecPath, swaggerEnabled = true }) {
    this._mcpServer  = mcpServer;
    this._port       = port;
    this._host       = host;
    this._base       = (baseUrl || '').replace(/\/+$/, '');
    this._name       = name;
    this._version    = version;
    this._swaggerEnabled  = swaggerEnabled;
    this._swaggerSpecPath = swaggerSpecPath || path.join(__dirname, 'http.openapi.yaml');
    this._httpServer = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._httpServer = http.createServer((req, res) => this._handleRequest(req, res));
    await new Promise((resolve, reject) => {
      // listen() never passes an error to its callback (that is the "listening" listener):
      // a bind failure (EADDRINUSE, EACCES) arrives as an "error" event, which would
      // otherwise be unhandled and crash the process instead of rejecting start().
      this._httpServer.once('error', reject);
      this._httpServer.listen(this._port, this._host, () => { this._httpServer.off('error', reject); resolve(); });
    });
    log.info(`${this._name} v${this._version} listening on ${this._host}:${this._port}${this._base || '/'}`);
  }

  async stop() {
    await new Promise(resolve => this._httpServer.close(resolve));
  }

  // ─── Request handler ───────────────────────────────────────────────────────

  async _handleRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url, `http://${req.headers.host}`);

    try {

      // ── MCP POST — JSON-RPC endpoint ──────────────────────────────────────
      if (req.method === 'POST' && url.pathname === `${this._base}/mcp`) {

        const authResult = await this._authenticate(req.headers);
        if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

        let msg;
        try { msg = await this._readJson(req); }
        catch { this._jsonRpcError(res, null, -32700, 'Parse error'); return; }

        // Notifications (no id) — acknowledge with 204, no body
        if (msg.id === undefined || msg.id === null) {
          res.writeHead(204); res.end(); return;
        }

        try {
          const result = await this._dispatch(msg.method, msg.params || {}, req.headers);
          this._json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
        } catch (err) {
          this._jsonRpcError(res, msg.id, err._rpcCode || -32603, err.message);
        }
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

  // ─── MCP method dispatch ───────────────────────────────────────────────────

  async _dispatch(method, params, headers = {}) {
    switch (method) {

      case 'initialize':
        return {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools:     { listChanged: true },
            resources: { subscribe: true, listChanged: true },
            prompts:   { listChanged: true },
            logging:   {}
          },
          serverInfo: { name: this._name, version: this._version }
        };

      case 'ping':
        return {};

      case 'tools/list':
        return this._mcpServer.listTools(params);

      case 'tools/call':
        return this._mcpServer.callTool(params, { headers });

      case 'resources/list':
        return this._mcpServer.listResources(params);

      case 'resources/templates/list':
        return this._mcpServer.listResourceTemplates(params);

      case 'resources/read':
        return this._mcpServer.readResource(params);

      case 'resources/subscribe':
        return this._mcpServer.subscribeResource(params);

      case 'resources/unsubscribe':
        return this._mcpServer.unsubscribeResource(params);

      case 'prompts/list':
        return this._mcpServer.listPrompts(params);

      case 'prompts/get':
        return this._mcpServer.getPrompt(params);

      case 'logging/setLevel':
        return this._mcpServer.setLoggingLevel(params);

      case 'completion/complete':
        return this._mcpServer.complete(params);

      default: {
        const err = new Error(`Method not found: ${method}`);
        err._rpcCode = -32601;
        throw err;
      }
    }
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
      const raw  = fs.readFileSync(this._swaggerSpecPath, 'utf8');
      const spec = yaml.load(raw);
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
  <title>McpServer — API Docs</title>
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

  _readJson(req) {
    return new Promise((resolve, reject) => {
      const c = [];
      req.on('data',  d  => c.push(d));
      req.on('end',   () => { try { resolve(JSON.parse(Buffer.concat(c).toString())); } catch { reject(); } });
      req.on('error', reject);
    });
  }

  _json(res, status, body) {
    const p = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }

  _jsonRpcError(res, id, code, message) {
    this._json(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  }
};