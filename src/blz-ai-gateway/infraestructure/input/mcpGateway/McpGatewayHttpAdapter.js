// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpGatewayHttpAdapter');

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const Hapi = require('@hapi/hapi');
const HapiRequestContext = require('../HapiRequestContext.js');
const UpstreamError = require('../../../application/helper/UpstreamError.js');

/**
 * McpGatewayHttpAdapter — Hapi.js HTTP server exposing McpGateway.
 *
 * Endpoints:
 *   POST   {prefix}/connections
 *   GET    {prefix}/connections
 *   DELETE {prefix}/connections/{connectionName}
 *
 *   GET    {prefix}/adapters
 *
 *   POST   {prefix}/register
 *   GET    {prefix}/status/{connectionName}
 *
 *   GET    {prefix}/tools
 *   GET    {prefix}/tools/{toolName}
 *   POST   {prefix}/tools/{toolName}/call
 *
 *   GET    {prefix}/resources
 *   GET    {prefix}/resources/templates/{connectionName}
 *   POST   {prefix}/resources/read
 *   POST   {prefix}/resources/subscribe/{connectionName}
 *   DELETE {prefix}/resources/subscribe/{connectionName}
 *
 *   GET    {prefix}/prompts
 *   POST   {prefix}/prompts/{promptName}/get
 *
 *   POST   {prefix}/log/{connectionName}
 *   POST   {prefix}/complete/{connectionName}
 *
 *   GET    /swagger        — Swagger UI
 *   GET    /swagger.json   — OpenAPI 3.0 spec
 */
module.exports = class McpGatewayHttpAdapter {

  /**
   * @param {object}     opts
   * @param {McpGateway} opts.mcpGateway
   * @param {number}     opts.port
   * @param {string}     [opts.host='0.0.0.0']
   * @param {string}     [opts.pathPrefix='']
   * @param {string}     [opts.swaggerSpecPath]  - Absolute path to http.openapi.yaml. Defaults to <__dirname>/http.openapi.yaml.
   * @param {boolean}    [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ mcpGateway, port, host = '0.0.0.0', pathPrefix = '', swaggerSpecPath, swaggerEnabled = true }) {
    this._gateway = mcpGateway;
    this._port    = port;
    this._host    = host;
    this._prefix  = (pathPrefix || '').replace(/\/+$/, '');
    this._swaggerEnabled  = swaggerEnabled;
    this._swaggerSpecPath = swaggerSpecPath || path.join(__dirname, 'http.openapi.yaml');
    this._server  = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    this._server = Hapi.server({
      port:   this._port,
      host:   this._host,
      routes: { cors: true }
    });
    HapiRequestContext.install(this._server, { transport: 'http' });
    this._registerRoutes();
    await this._server.start();
    log.info(`listening on ${this._server.info.uri}${this._prefix}`);
  }

  async stop() {
    if (this._server) await this._server.stop();
  }

  // ─── Routes ────────────────────────────────────────────────────────────────

  _registerRoutes() {
    const p = this._prefix;

    // ── POST /connections ────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/connections`,
      handler: async (req, h) => {
        try {
          await this._gateway.addConnection(req.payload || {});
          return h.response({ added: true }).code(201);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── GET /connections ─────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/connections`,
      handler: async (req, h) => {
        try {
          const names = await this._gateway.listConnectionNames();
          return h.response({ connections: names });
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── DELETE /connections/{connectionName} ─────────────────────────────────
    this._server.route({
      method: 'DELETE', path: `${p}/connections/{connectionName}`,
      handler: async (req, h) => {
        try {
          await this._gateway.removeConnection(req.params.connectionName);
          return h.response({ removed: true });
        } catch (err) { return h.response({ error: err.message }).code(
          err.message.includes('not found') ? 404 : 500
        ); }
      }
    });

    // ── GET /adapters ────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/adapters`,
      handler: async (req, h) => {
        try {
          const names = this._gateway.listTransportNames();
          return h.response({ adapters: names });
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

  
    // ── POST /register ───────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/register`,
      handler: async (req, h) => {
        try {
          await this._gateway.addConnection(req.payload || {});
          return h.response({ registered: true }).code(201);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── GET /status/{connectionName} ─────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/status/{connectionName}`,
      handler: async (req, h) => {
        try {
          const status = await this._gateway.getStatus(req.params.connectionName);
          return h.response(status);
        } catch (err) { return h.response({ error: err.message }).code(
          err.message.includes('not found') ? 404 : 500
        ); }
      }
    });

    // ── GET /tools ───────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/tools`,
      handler: async (req, h) => {
        try {
          const opts = {};
          if (req.query.cursor)     opts.cursor     = req.query.cursor;
          if (req.query.limit)      opts.limit      = parseInt(req.query.limit);
          if (req.query.connection) opts.connection  = req.query.connection;
          if (req.query.role)       opts.role        = req.query.role;
          const result = await this._gateway.listTools(opts);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── GET /tools/{toolName} ────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/tools/{toolName}`,
      handler: async (req, h) => {
        try {
          const tool = await this._gateway.getTool(req.params.toolName);
          if (!tool) return h.response({ error: `Tool "${req.params.toolName}" not found` }).code(404);
          return h.response(tool);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── POST /tools/{toolName}/call ──────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/tools/{toolName}/call`,
      handler: async (req, h) => {
        try {
          const result = await this._gateway.callTool(
            req.params.toolName,
            req.payload?.arguments || req.payload || {}
          );
          return h.response(result);
        } catch (err) {
          // Upstream HTTP error (e.g. the backend's 401) → same status, body and
          // WWW-Authenticate as AiGatewayHttpAdapter answers with.
          if (err instanceof UpstreamError) {
            const res = h.response(err.toResponseBody()).code(err.httpStatus);
            for (const [k, v] of Object.entries(err.headers)) res.header(k, v);
            return res;
          }
          return h.response({ error: err.message }).code(err.message.includes('not found') ? 404 : 500);
        }
      }
    });

    // ── GET /resources ───────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/resources`,
      handler: async (req, h) => {
        try {
          const opts = {};
          if (req.query.cursor)     opts.cursor     = req.query.cursor;
          if (req.query.limit)      opts.limit      = parseInt(req.query.limit);
          if (req.query.connection) opts.connection  = req.query.connection;
          const result = await this._gateway.listResources(opts);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── GET /resources/templates/{connectionName} ────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/resources/templates/{connectionName}`,
      handler: async (req, h) => {
        try {
          const result = await this._gateway.listResourceTemplates(req.params.connectionName);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── POST /resources/read ─────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/resources/read`,
      handler: async (req, h) => {
        try {
          const { uri } = req.payload || {};
          if (!uri) return h.response({ error: '"uri" is required' }).code(400);
          const result = await this._gateway.readResource(uri);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(
          err.message.includes('not found') ? 404 : 500
        ); }
      }
    });

    // ── POST /resources/subscribe/{connectionName} ───────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/resources/subscribe/{connectionName}`,
      handler: async (req, h) => {
        try {
          const { uri } = req.payload || {};
          if (!uri) return h.response({ error: '"uri" is required' }).code(400);
          await this._gateway.subscribeResource(req.params.connectionName, uri);
          return h.response({ subscribed: true });
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── DELETE /resources/subscribe/{connectionName} ─────────────────────────
    this._server.route({
      method: 'DELETE', path: `${p}/resources/subscribe/{connectionName}`,
      handler: async (req, h) => {
        try {
          const { uri } = req.payload || {};
          if (!uri) return h.response({ error: '"uri" is required' }).code(400);
          await this._gateway.unsubscribeResource(req.params.connectionName, uri);
          return h.response({ unsubscribed: true });
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── GET /prompts ─────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/prompts`,
      handler: async (req, h) => {
        try {
          const opts = {};
          if (req.query.cursor)     opts.cursor     = req.query.cursor;
          if (req.query.limit)      opts.limit      = parseInt(req.query.limit);
          if (req.query.connection) opts.connection  = req.query.connection;
          const result = await this._gateway.listPrompts(opts);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── POST /prompts/{promptName}/get ───────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/prompts/{promptName}/get`,
      handler: async (req, h) => {
        try {
          const result = await this._gateway.getPrompt(
            req.params.promptName,
            req.payload?.arguments || {}
          );
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(
          err.message.includes('not found') ? 404 : 500
        ); }
      }
    });

    // ── POST /log/{connectionName} ───────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/log/{connectionName}`,
      handler: async (req, h) => {
        try {
          await this._gateway.setLogLevel(req.params.connectionName, req.payload?.level);
          return h.response({ ok: true });
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
    });

    // ── POST /complete/{connectionName} ──────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/complete/{connectionName}`,
      handler: async (req, h) => {
        try {
          const { ref, argument } = req.payload || {};
          const result = await this._gateway.complete(req.params.connectionName, ref, argument);
          return h.response(result);
        } catch (err) { return h.response({ error: err.message }).code(500); }
      }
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
  <title>McpGateway — API Docs</title>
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
};