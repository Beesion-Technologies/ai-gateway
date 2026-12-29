// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('McpRestServerAdminHttpAdapter');

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const Hapi = require('@hapi/hapi');
const HapiRequestContext = require('../../../blz-ai-gateway/infraestructure/input/HapiRequestContext.js');

/**
 * McpRestServerAdminHttpAdapter — Hapi.js HTTP server exposing McpRestServer's
 * admin surface (registered REST services and the MCP tools generated from
 * them). Distinct from McpServerHttpAdapter/HttpSseAdapter/WebSocketAdapter
 * (blz-ai-gateway/infraestructure/input/mcpServer/) — those implement the
 * generic MCP JSON-RPC protocol (tools/list, tools/call, ...) for any
 * IMcpServer; this one is specific to McpRestServer's own management API
 * (registerService/searchServices/deleteService/refreshTools/searchTools/
 * saveTool), which no other IMcpServer implementation exposes.
 *
 * Auth A — protecting THIS admin API:
 *   Delegated to `mcpServer.authenticate(headers)` (McpRestServer's own
 *   AuthenticationService, configured via McpRestServerFactory's
 *   `authentication` block). Falls back to open access if the passed-in
 *   `mcpServer` exposes no `authenticate()` method. Validated on every
 *   request except /swagger and /swagger.json. Returns HTTP 401 if invalid.
 *
 * Endpoints:
 *   POST   {prefix}/mcp/rest-server/service
 *   GET    {prefix}/mcp/rest-server/service
 *   GET    {prefix}/mcp/rest-server/service/{name}
 *   DELETE {prefix}/mcp/rest-server/service/{name}
 *   POST   {prefix}/mcp/rest-server/service/{name}/refresh
 *   GET    {prefix}/mcp/rest-server/tool
 *   POST   {prefix}/mcp/rest-server/tool
 *   GET    {prefix}/mcp/rest-server/tool/{name}
 *   GET    {prefix}/status
 *
 *   GET    /swagger        — Swagger UI (no auth required)
 *   GET    /swagger.json   — OpenAPI 3.0 spec (no auth required)
 */
module.exports = class McpRestServerAdminHttpAdapter {

  /**
   * @param {object}       opts
   * @param {McpRestServer} opts.mcpServer
   * @param {number}       [opts.port=3000]
   * @param {string}       [opts.host='0.0.0.0']
   * @param {string}       [opts.pathPrefix='']
   * @param {string}       [opts.swaggerSpecPath]      - Absolute path to admin.openapi.yaml. Defaults to <__dirname>/admin.openapi.yaml.
   * @param {boolean}      [opts.swaggerEnabled=true]  - Set false to disable /swagger and /swagger.json.
   */
  constructor({ mcpServer, port = 3000, host = '0.0.0.0', pathPrefix = '', swaggerSpecPath, swaggerEnabled = true, healthService = null }) {
    this._health = healthService; // GET /health/live, /health/ready
    this._mcpServer       = mcpServer;
    this._port            = port;
    this._host            = host;
    this._prefix          = (pathPrefix || '').replace(/\/+$/, '');
    this._swaggerEnabled  = swaggerEnabled;
    this._swaggerSpecPath = swaggerSpecPath || path.join(__dirname, 'admin.openapi.yaml');
    this._server           = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._server = Hapi.server({ port: this._port, host: this._host, routes: { cors: true } });
    HapiRequestContext.install(this._server, { transport: 'http' });
    this._registerRoutes();
    this._registerAuth();
    await this._server.start();
    log.info(`listening on ${this._server.info.uri}${this._prefix}`);
  }

  async stop() { if (this._server) await this._server.stop(); }

  // ─── Routes ────────────────────────────────────────────────────────────────

  _registerRoutes() {
    const p = this._prefix;

    // ── POST /mcp/rest-server/service ────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/mcp/rest-server/service`,
      handler: async (req, h) => this._handle(h, () => this._mcpServer.registerService(req.payload || {}), 201)
    });

    // ── GET /mcp/rest-server/service ─────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/rest-server/service`,
      handler: async (req, h) => this._handle(h, () => this._mcpServer.searchServices(this._searchOpts(req.query)))
    });

    // ── GET /mcp/rest-server/service/{name} ──────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/rest-server/service/{name}`,
      handler: async (req, h) => this._handle(h, async () => {
        const service = await this._mcpServer.getService(req.params.name);
        if (!service) throw new Error(`Service "${req.params.name}" not found`);
        return service;
      })
    });

    // ── DELETE /mcp/rest-server/service/{name} ───────────────────────────────
    this._server.route({
      method: 'DELETE', path: `${p}/mcp/rest-server/service/{name}`,
      handler: async (req, h) => this._handle(h, async () => {
        await this._mcpServer.deleteService(req.params.name);
        return { deleted: true };
      })
    });

    // ── POST /mcp/rest-server/service/{name}/refresh ─────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/mcp/rest-server/service/{name}/refresh`,
      handler: async (req, h) => this._handle(h, () => this._mcpServer.refreshTools(req.params.name))
    });

    // ── GET /mcp/rest-server/tool ────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/rest-server/tool`,
      handler: async (req, h) => this._handle(h, () => this._mcpServer.searchTools(this._searchOpts(req.query, ['groupName', 'enabled'])))
    });

    // ── POST /mcp/rest-server/tool ────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/mcp/rest-server/tool`,
      handler: async (req, h) => this._handle(h, async () => {
        await this._mcpServer.saveTool(req.payload || {});
        return { saved: true };
      })
    });

    // ── GET /mcp/rest-server/tool/{name} ─────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/rest-server/tool/{name}`,
      handler: async (req, h) => this._handle(h, async () => {
        const tool = await this._mcpServer.getTool(req.params.name);
        if (!tool) throw new Error(`Tool "${req.params.name}" not found`);
        return tool;
      })
    });

    // ── GET /status ───────────────────────────────────────────────────────────
    // Same path the container's healthcheck already probes on this transport,
    // kept so replacing
    // McpServerHttpAdapter with this admin adapter on the `http` transport
    // doesn't break it.
    this._server.route({
      method: 'GET', path: `${p}/health/live`,
      handler: async (req, h) => h.response(this._health?.live() ?? { status: 'ok' }).code(200)
    });
    this._server.route({
      method: 'GET', path: `${p}/health/ready`,
      handler: async (req, h) => {
        const { httpStatus = 200, ...body } = this._health ? await this._health.ready() : { status: 'ok', checks: [] };
        return h.response(body).code(httpStatus);
      }
    });
    this._server.route({
      method: 'GET', path: `${p}/status`,
      handler: async (req, h) => this._handle(h, () => this._mcpServer.getStatus())
    });

    // ── Swagger docs ──────────────────────────────────────────────────────────
    this._registerSwagger();
  }

  // ─── Swagger ────────────────────────────────────────────────────────────────

  /**
   * Registers GET /swagger (UI) and GET /swagger.json (spec).
   * Set swaggerEnabled=false in the constructor to skip them entirely.
   */
  _registerSwagger() {
    if (!this._swaggerEnabled) return;

    const specPath = this._swaggerSpecPath;

    this._server.route({
      method: 'GET',
      path: '/swagger.json',
      handler: (req, h) => {
        try {
          const raw  = fs.readFileSync(specPath, 'utf8');
          const spec = yaml.load(raw);
          return h.response(spec).type('application/json');
        } catch (err) {
          return h.response({ error: `Cannot load spec: ${err.message}` }).code(500);
        }
      }
    });

    this._server.route({
      method: 'GET',
      path: '/swagger',
      handler: (req, h) => {
        const cdnBase = 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14';
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>McpRestServer Admin — API Docs</title>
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
        return h.response(html).type('text/html');
      }
    });

    log.info('Swagger UI → /swagger   Spec → /swagger.json');
  }

  // ─── Auth A ────────────────────────────────────────────────────────────────

  _registerAuth() {
    this._server.ext('onPreHandler', async (request, h) => {
      // Swagger routes are always public
      if (request.path === '/swagger' || request.path === '/swagger.json') {
        return h.continue;
      }
      if (request.path === `${this._prefix}/health/live` || request.path === `${this._prefix}/health/ready`) {
        return h.continue;
      }
      const result = await this._authenticate(request.headers);
      if (!result.valid) {
        return h.response({ error: result.reason || 'Unauthorized' }).code(401).takeover();
      }
      return h.continue;
    });
  }

  async _authenticate(headers) {
    if (typeof this._mcpServer?.authenticate === 'function') {
      return this._mcpServer.authenticate(headers);
    }
    return { valid: true };
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  async _handle(h, fn, successCode = 200) {
    try {
      const result = await fn();
      return h.response(result ?? { ok: true }).code(successCode);
    } catch (err) {
      const code = err.message?.includes('not found') ? 404 : 500;
      return h.response({ error: err.message }).code(code);
    }
  }

  /**
   * Builds a search opts object from query params, parsing `tags` (comma-
   * separated), `limit`/`offset` (integers), and any extra boolean/string
   * keys the caller lists (e.g. `enabled` for tool search).
   */
  _searchOpts(query, extraKeys = []) {
    const opts = {};
    if (query.name)        opts.name        = query.name;
    if (query.description) opts.description = query.description;
    if (query.tags)         opts.tags        = query.tags.split(',').map(t => t.trim()).filter(Boolean);
    if (query.limit)        opts.limit       = parseInt(query.limit, 10);
    if (query.offset)       opts.offset      = parseInt(query.offset, 10);
    if (query.view)         opts.view        = query.view;
    for (const key of extraKeys) {
      if (query[key] === undefined) continue;
      opts[key] = key === 'enabled' ? query[key] === 'true' : query[key];
    }
    return opts;
  }
};
