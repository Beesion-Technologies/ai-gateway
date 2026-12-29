// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentServerHttpAdapter');
const fs                    = require('fs');
const path                  = require('path');
const yaml                  = require('js-yaml');   // npm i js-yaml
const http                  = require('http');
const AgentServerDispatcher = require('./AgentServerDispatcher');

/**
 * AgentServerHttpAdapter — plain HTTP transport adapter for any IAgentServer.
 *
 * Stateless REST — each request is independent, no persistent connection.
 * Suitable for clients using AgentHttpClient.
 *
 * Auth A — protecting THIS agent server:
 *   Configured via the `auth` constructor option:
 *     { type: 'bearer',  token: 'xxx' }
 *     { type: 'basic',   username: 'u', password: 'p' }
 *     { type: 'apikey',  header: 'X-Api-Key', value: 'xxx' }
 *   Validated on every request. Returns HTTP 401 if invalid.
 *
 * A2A Endpoints:
 *   POST   {prefix}/agents/load
 *   DELETE {prefix}/agents/{agentName}
 *   GET    {prefix}/agents/{agentName}
 *   GET    {prefix}/agent-cards?limit=&offset=      (catalog for agent registries)
 *   GET    {prefix}/{agentName}/.well-known/agent-card.json   (A2A 1.0)
 *   GET    {prefix}/{agentName}/.well-known/agent.json        (pre-1.0 alias)
 *   POST   {prefix}/{agentName}/welcome
 *   POST   {prefix}/tasks/send
 *   GET    {prefix}/tasks/{taskId}
 *   DELETE {prefix}/tasks/{taskId}
 *   POST   {prefix}/tasks/{taskId}/cancel
 *   POST   {prefix}/tasks/{taskId}/fail
 *   POST   {prefix}/tasks/{taskId}/reply
 *   GET    {prefix}/tasks/{taskId}/trace
 *   DELETE {prefix}/tasks/{taskId}/trace
 *   GET    {prefix}/status
 *
 *   GET    /swagger        — Swagger UI (no auth required)
 *   GET    /swagger.json   — OpenAPI 3.0 spec (no auth required)
 */
module.exports = class AgentServerHttpAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.agentServer
   * @param {number} [opts.port=3000]
   * @param {string} [opts.host='0.0.0.0']
   * @param {string} [opts.pathPrefix='']
   * @param {string} [opts.swaggerSpecPath]      - Absolute path to http.openapi.yaml. Defaults to <__dirname>/http.openapi.yaml.
   * @param {boolean} [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ agentServer, port = 3000, host = '0.0.0.0', pathPrefix = '', swaggerSpecPath, swaggerEnabled = true, healthService = null }) {
    this._health = healthService; // GET /health/live, /health/ready
    this._dispatcher = new AgentServerDispatcher(agentServer);
    this._agentServer = agentServer;
    this._port       = port;
    this._host       = host;
    this._prefix     = (pathPrefix || '').replace(/\/+$/, '');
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
    log.info(`listening on http://${this._host}:${this._port}${this._prefix || '/'}`);
  }

  async stop() {
    if (!this._httpServer) return;
    await new Promise(resolve => this._httpServer.close(resolve));
    this._httpServer = null;
  }

  // ─── Request handler ───────────────────────────────────────────────────────

  async _handleRequest(req, res) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    // Without it a browser allows only GET/POST/HEAD after a preflight: DELETE /agents/{name} and
    // DELETE /tasks/{id} would be blocked for browser clients (the Management console calls this API).
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url  = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;
    const p    = this._prefix;

    // ── Swagger UI — always public ─────────────────────────────────────────
    if (req.method === 'GET' && path === '/swagger.json') { this._serveSwaggerJson(res); return; }
    if (req.method === 'GET' && path === '/swagger')      { this._serveSwaggerUi(res); return; }
    // Probes: public, before authentication.
    if (req.method === 'GET' && path === `${p}/health/live`) { this._json(res, 200, this._health?.live() ?? { status: 'ok' }); return; }
    if (req.method === 'GET' && path === `${p}/health/ready`) {
      const { httpStatus = 200, ...body } = this._health ? await this._health.ready() : { status: 'ok', checks: [] };
      this._json(res, httpStatus, body); return;
    }

    const authResult = await this._authenticate(req.headers);
    if (!authResult.valid) { this._json(res, 401, { error: authResult.reason }); return; }

    try {

      // ── Status ────────────────────────────────────────────────────────────
      if (req.method === 'GET' && path === `${p}/status`) {
        this._json(res, 200, await this._agentServer.getStatus?.() || { status: 'ok' }); return;
      }

      // ── Agent management ──────────────────────────────────────────────────
      if (req.method === 'POST' && path === `${p}/agents/load`) {
        const body   = await this._readJson(req);
        const result = await this._dispatcher.dispatch('agents.saveAgent', body);
        this._json(res, 200, result); return;
      }

      const agentMatch = path.match(new RegExp(`^${p}/agents/([^/]+)$`));
      if (agentMatch) {
        const agentName = decodeURIComponent(agentMatch[1]);
        if (req.method === 'GET') {
          const result = await this._dispatcher.dispatch('agents.getAgent', { agentName });
          this._json(res, 200, result); return;
        }
        if (req.method === 'DELETE') {
          await this._dispatcher.dispatch('agents.deleteAgent', { agentName });
          res.writeHead(204); res.end(); return;
        }
      }

      // ── Discovery ─────────────────────────────────────────────────────────
      if (req.method === 'GET' && path === `${p}/agent-cards`) {
        const result = await this._dispatcher.dispatch('agents.listCards', {
          limit:  url.searchParams.get('limit')  ?? undefined,
          offset: url.searchParams.get('offset') ?? undefined
        });
        this._json(res, 200, result); return;
      }

      const cardMatch = path.match(new RegExp(`^${p}/([^/]+)/\\.well-known/agent(?:-card)?\\.json$`));
      if (req.method === 'GET' && cardMatch) {
        const result = await this._dispatcher.dispatch('agents.getCard', { agentName: decodeURIComponent(cardMatch[1]) });
        this._json(res, 200, result); return;
      }

      const welcomeMatch = path.match(new RegExp(`^${p}/([^/]+)/welcome$`));
      if (req.method === 'POST' && welcomeMatch) {
        const body   = await this._readJson(req);
        const result = await this._dispatcher.dispatch('agents.welcome', {
          agentName: decodeURIComponent(welcomeMatch[1]),
          skill:     body.skill,
          data:      body.data || {}
        });
        this._json(res, 200, result); return;
      }

      // ── Task lifecycle ────────────────────────────────────────────────────
      if (req.method === 'POST' && path === `${p}/tasks/send`) {
        const body   = await this._readJson(req);
        const result = await this._dispatcher.dispatch('tasks.send', { payload: body });
        this._json(res, 202, result); return;
      }

      const taskMatch = path.match(new RegExp(`^${p}/tasks/([^/]+)$`));
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        if (req.method === 'GET') {
          const result = await this._dispatcher.dispatch('tasks.get', { taskId });
          this._json(res, 200, result); return;
        }
        if (req.method === 'DELETE') {
          await this._dispatcher.dispatch('tasks.delete', { taskId });
          res.writeHead(204); res.end(); return;
        }
      }

      const taskActionMatch = path.match(new RegExp(`^${p}/tasks/([^/]+)/([^/]+)$`));
      if (taskActionMatch) {
        const taskId = decodeURIComponent(taskActionMatch[1]);
        const action = taskActionMatch[2];

        if (req.method === 'POST' && action === 'cancel') {
          const result = await this._dispatcher.dispatch('tasks.cancel', { taskId });
          this._json(res, 200, result); return;
        }
        if (req.method === 'POST' && action === 'fail') {
          const body   = await this._readJson(req);
          const result = await this._dispatcher.dispatch('tasks.fail', { taskId, errorMessage: body.message });
          this._json(res, 200, result); return;
        }
        if (req.method === 'POST' && action === 'reply') {
          const body   = await this._readJson(req);
          const result = await this._dispatcher.dispatch('tasks.reply', { taskId, payload: body });
          this._json(res, 202, result); return;
        }
        if (req.method === 'GET' && action === 'trace') {
          const result = await this._dispatcher.dispatch('tasks.getTrace', { taskId });
          this._json(res, 200, result); return;
        }
        if (req.method === 'DELETE' && action === 'trace') {
          await this._dispatcher.dispatch('tasks.deleteTrace', { taskId });
          res.writeHead(204); res.end(); return;
        }
      }

      this._json(res, 404, { error: 'Not Found' });

    } catch (err) {
      log.error(`error: ${err.message}`, { err });
      const code = err.message?.includes('not found')        ? 404
                 : err.message?.includes('already in state') ? 409
                 : err.message?.includes('not waiting')      ? 409
                 : 500;
      if (!res.headersSent) this._json(res, code, { error: err.message });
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
  <title>AgentServer — API Docs</title>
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
      req.on('end',   () => { try { resolve(JSON.parse(Buffer.concat(c).toString())); } catch { resolve({}); } });
      req.on('error', reject);
    });
  }

  _json(res, status, body) {
    // A handler with nothing to return (agents.saveAgent) answers an empty object: JSON.stringify(undefined)
    // is undefined, which made the response itself fail (500) after the work was done.
    const p = JSON.stringify(body === undefined ? {} : body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
    res.end(p);
  }
};