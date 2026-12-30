// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentServerWebSocketAdapter');
const path                  = require('path');
const yaml                  = require('js-yaml');   // npm i js-yaml
const http                  = require('http');
const SafeServer = require('../SafeServer.js');
const { WebSocketServer }   = require('ws');
const AgentServerDispatcher = require('./AgentServerDispatcher');

/**
 * AgentServerWebSocketAdapter — WebSocket transport adapter for any IAgentServer.
 *
 * Suitable for clients using AgentWebSocketClient.
 *
 * Auth A — protecting THIS agent server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated during the WebSocket upgrade handshake.
 *   Responds with HTTP 401 and destroys the socket if invalid.
 *
 * Endpoints:
 *   WS   {prefix}/         — WebSocket A2A channel
 *   GET  {prefix}/status   — service status (plain HTTP)
 *   GET  /asyncapi         — AsyncAPI docs UI (no auth required)
 *   GET  /asyncapi.json    — AsyncAPI 3.0 spec (no auth required)
 */
module.exports = class AgentServerWebSocketAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.agentServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.pathPrefix='']
   * @param {string} [opts.asyncapiSpecPath]      - Absolute path to asyncapi.yaml. Defaults to <__dirname>/asyncapi.yaml.
   * @param {boolean} [opts.asyncapiEnabled=true] - Set false to disable /asyncapi and /asyncapi.json.
   */
  constructor({ agentServer, port = 3000, host = '0.0.0.0', pathPrefix = '', asyncapiSpecPath, asyncapiEnabled = true }) {
    this._dispatcher  = new AgentServerDispatcher(agentServer);
    this._agentServer = agentServer;
    this._port        = port;
    this._host        = host;
    this._prefix      = (pathPrefix || '').replace(/\/+$/, '');
    this._asyncapiEnabled  = asyncapiEnabled;
    this._asyncapiSpecPath = asyncapiSpecPath || path.join(__dirname, 'asyncapi.yaml');
    this._httpServer  = null;
    this._wss         = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._httpServer = http.createServer(SafeServer.request((req, res, url) => this._handleHttp(req, res, url)));
    this._wss        = new WebSocketServer({ noServer: true, maxPayload: SafeServer.MAX_MESSAGE_BYTES });
    this._stopKeepAlive = SafeServer.keepAlive(this._wss);

    this._wss.on('connection', (ws) => this._handleConnection(ws));

    this._httpServer.on('upgrade', SafeServer.upgrade(async (req, socket, head, url) => {
      // Only upgrade requests targeting the configured prefix path
      if (url.pathname !== `${this._prefix}/` && url.pathname !== this._prefix) {
        socket.destroy();
        return;
      }

      // Auth A: validate during the upgrade handshake
      const authResult = await this._authenticate(req.headers);
      if (!authResult.valid) {
        const msg = authResult.reason || 'Unauthorized';
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`
        );
        socket.destroy();
        return;
      }

      this._wss.handleUpgrade(req, socket, head, ws => {
        this._wss.emit('connection', ws);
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

  _handleConnection(ws) {
    ws.on('message', SafeServer.listener(async (raw) => {
      const msg = SafeServer.message(raw);
      if (!msg) { ws.send(JSON.stringify({ id: null, error: 'Invalid JSON' })); return; }

      const response = await this._dispatcher.handle(msg);
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(response));
    }));

    ws.on('error', err => log.error(`ws error: ${err.message}`, { err }));
  }


  // ─── Auth A ────────────────────────────────────────────────────────────────

  /**
   * Delegates authentication to the gateway's AuthenticationService.
   * AgentGateway receives AuthenticationService via constructor and exposes
   * authenticate(headers) — adapters never hold a direct reference.
   *
   * Falls back to { valid: true } (open access) if the gateway exposes
   * no authenticate() method — e.g. in tests using a plain server stub.
   */
  async _authenticate(headers) {
    const server = this._agentServer;
    if (typeof server?.authenticate === 'function') {
      return server.authenticate(headers);
    }
    return { valid: true };
  }

  // ─── HTTP ops ──────────────────────────────────────────────────────────────

  async _handleHttp(req, res, url) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (req.method === 'GET' && url.pathname === `${this._prefix}/status`) {
      const p = JSON.stringify(await this._agentServer.getStatus?.() || { status: 'ok' });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
      res.end(p); return;
    }

    // ── AsyncAPI docs ──────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/asyncapi.json') { this._serveAsyncApiJson(res); return; }
    if (req.method === 'GET' && url.pathname === '/asyncapi')      { this._serveAsyncApiUi(res); return; }

    const p = JSON.stringify({ error: 'Not Found' });
    res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }

  // ─── AsyncAPI ────────────────────────────────────────────────────────────────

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
   * client-side via @asyncapi/react-component from a CDN.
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
  <title>AgentServer WebSocket — AsyncAPI Docs</title>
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