// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpServerWebSocketAdapter');
const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const { WebSocketServer } = require('ws');
const http                = require('http');

/**
 * McpServerWebSocketAdapter — WebSocket transport adapter for McpRestServer.
 *
 * Auth A — protecting THIS MCP server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated during the WebSocket upgrade handshake (HTTP headers).
 *   Responds with HTTP 401 and destroys the socket if invalid.
 *
 * Endpoints:
 *   WS   {base}/mcp      — WebSocket MCP channel
 *   GET  {base}/status   — service status
 *   GET  /asyncapi       — docs page + live console (no auth required)
 *   GET  /asyncapi.json  — AsyncAPI 3.0 spec (no auth required)
 */
module.exports = class McpServerWebSocketAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.mcpServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.basePath='']
   * @param {string} [opts.name='mcp-server']
   * @param {string} [opts.version='1.0.0']
   * @param {string} [opts.asyncapiSpecPath]      - Absolute path to asyncapi.yaml. Defaults to <__dirname>/asyncapi.yaml.
   * @param {boolean} [opts.asyncapiEnabled=true] - Set false to disable /asyncapi and /asyncapi.json.
   */
  constructor({ mcpServer, port = 3000, host = '0.0.0.0', basePath = '', name = 'mcp-server', version = '1.0.0', asyncapiSpecPath, asyncapiEnabled = true }) {
    this._mcpServer  = mcpServer;
    this._port       = port;
    this._host       = host;
    this._base       = (basePath || '').replace(/\/+$/, '');
    this._name       = name;
    this._version    = version;
    this._asyncapiEnabled  = asyncapiEnabled;
    this._asyncapiSpecPath = asyncapiSpecPath || path.join(__dirname, 'asyncapi.yaml');
    this._httpServer = null;
    this._wss        = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._httpServer = http.createServer((req, res) => this._handleHttp(req, res));
    this._wss        = new WebSocketServer({ noServer: true });

    this._wss.on('connection', (ws) => this._handleConnection(ws));

    this._httpServer.on('upgrade', async (req, socket, head) => {
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname !== `${this._base}/mcp`) {
        socket.destroy();
        return;
      }

      // Auth A: validate during the upgrade handshake before the WS is opened
      const authResult = await this._authenticate(req.headers);
      if (!authResult.valid) {
        const msg = authResult.reason || 'Unauthorized';
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`
        );
        socket.destroy();
        return;
      }

      // Attach headers to the ws object so _handleConnection can forward them (Auth B)
      this._wss.handleUpgrade(req, socket, head, ws => {
        ws._mcpHeaders = req.headers;
        ws._mcpPrincipal = authResult.principal;
        this._wss.emit('connection', ws);
      });
    });

    await new Promise((resolve, reject) => {
      // listen() never passes an error to its callback (that is the "listening" listener):
      // a bind failure (EADDRINUSE, EACCES) arrives as an "error" event, which would
      // otherwise be unhandled and crash the process instead of rejecting start().
      this._httpServer.once('error', reject);
      this._httpServer.listen(this._port, this._host, () => { this._httpServer.off('error', reject); resolve(); });
    });

    log.info(`WS  ws://${this._host}:${this._port}${this._base}/mcp`);
    log.info(`OPS http://${this._host}:${this._port}${this._base}/status`);
  }

  async stop() {
    await new Promise(resolve => this._wss.close(resolve));
    await new Promise(resolve => this._httpServer.close(resolve));
  }

  // ─── WebSocket connection ──────────────────────────────────────────────────

  _handleConnection(ws) {
    const caller = { principal: ws._mcpPrincipal, headers: ws._mcpHeaders || {} };

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch {
        this._send(ws, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }

      // Notifications (no id) — no response expected
      if (msg.id === undefined || msg.id === null) return;

      try {
        const result = await this._dispatch(msg.method, msg.params || {}, caller);
        this._send(ws, { jsonrpc: '2.0', id: msg.id, result });
      } catch (err) {
        this._send(ws, {
          jsonrpc: '2.0', id: msg.id,
          error: { code: err._rpcCode || -32603, message: err.message }
        });
      }
    });

    ws.on('error', err => log.error(`ws error: ${err.message}`, { err }));
  }

  // ─── MCP method dispatch ───────────────────────────────────────────────────

  async _dispatch(method, params, caller = {}) {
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
        return this._mcpServer.listTools(params, caller);

      case 'tools/call':
        return this._mcpServer.callTool(params, caller);

      case 'resources/list':
        return this._mcpServer.listResources(params, caller);

      case 'resources/templates/list':
        return this._mcpServer.listResourceTemplates(params, caller);

      case 'resources/read':
        return this._mcpServer.readResource(params, caller);

      case 'resources/subscribe':
        return this._mcpServer.subscribeResource(params, caller);

      case 'resources/unsubscribe':
        return this._mcpServer.unsubscribeResource(params, caller);

      case 'prompts/list':
        return this._mcpServer.listPrompts(params, caller);

      case 'prompts/get':
        return this._mcpServer.getPrompt(params, caller);

      case 'logging/setLevel':
        return this._mcpServer.setLoggingLevel(params, caller);

      case 'completion/complete':
        return this._mcpServer.complete(params, caller);

      default: {
        const err = new Error(`Method not found: ${method}`);
        err._rpcCode = -32601;
        throw err;
      }
    }
  }


  // ─── HTTP ops ──────────────────────────────────────────────────────────────

  async _handleHttp(req, res) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === `${this._base}/status`) {
      this._json(res, 200, await this._mcpServer.getStatus()); return;
    }

    // ── AsyncAPI docs ──────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/asyncapi.json') { this._serveAsyncApiJson(res); return; }
    if (req.method === 'GET' && url.pathname === '/asyncapi')      { this._serveAsyncApiUi(res); return; }

    this._json(res, 404, { error: 'Not Found' });
  }

  // ─── AsyncAPI ────────────────────────────────────────────────────────────────

  /**
   * GET /asyncapi.json — serves the AsyncAPI 3.0 spec as JSON (no auth required).
   */
  _serveAsyncApiJson(res) {
    if (!this._asyncapiEnabled) { this._json(res, 404, { error: 'Not Found' }); return; }
    try {
      const raw  = fs.readFileSync(this._asyncapiSpecPath, 'utf8');
      const spec = yaml.load(raw);
      const body = JSON.stringify(spec);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    } catch (err) {
      this._json(res, 500, { error: `Cannot load spec: ${err.message}` });
    }
  }

  /**
   * GET /asyncapi — the docs page of this channel (no auth required): how to connect, the MCP
   * methods with examples and a live console (McpWebSocketDocsPage.js). Self-contained, no CDN;
   * the AsyncAPI contract itself is /asyncapi.json.
   */
  _serveAsyncApiUi(res) {
    if (!this._asyncapiEnabled) { this._json(res, 404, { error: 'Not Found' }); return; }
    const html = require('./McpWebSocketDocsPage.js').render({ name: this._name, version: this._version, basePath: this._base });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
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

  // ─── Utilities ─────────────────────────────────────────────────────────────

  _send(ws, payload) {
    if (ws.readyState === ws.OPEN)
      ws.send(JSON.stringify(payload));
  }

  _json(res, status, body) {
    const p = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }
};