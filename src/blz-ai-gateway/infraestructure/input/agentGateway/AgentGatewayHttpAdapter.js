// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AgentGatewayHttpAdapter');

const fs   = require('fs');
const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml
const Hapi = require('@hapi/hapi');
const HapiRequestContext = require('../HapiRequestContext.js');

/**
 * AgentGatewayHttpAdapter — Hapi.js HTTP server exposing AgentGateway.
 *
 * Endpoints:
 *   POST   {prefix}/connections
 *   GET    {prefix}/connections
 *   GET    {prefix}/connections/{connectionName}
 *   PUT    {prefix}/connections/{connectionName}
 *   DELETE {prefix}/connections/{connectionName}
 *
 *   POST   {prefix}/agents/register
 *   GET    {prefix}/agents
 *   GET    {prefix}/agents/search
 *   GET    {prefix}/agents/{agentName}
 *   POST   {prefix}/agents/{agentName}/welcome
 *   GET    {prefix}/skills/search
 *
 *   POST   {prefix}/{agentName}/tasks/send
 *   GET    {prefix}/{agentName}/tasks/{taskId}
 *   POST   {prefix}/{agentName}/tasks/{taskId}/cancel
 *   DELETE {prefix}/{agentName}/tasks/{taskId}
 *   POST   {prefix}/{agentName}/tasks/{taskId}/reply
 *   POST   {prefix}/{agentName}/tasks/{taskId}/fail
 *
 *   GET    /swagger        — Swagger UI
 *   GET    /swagger.json   — OpenAPI 3.0 spec
 */
module.exports = class AgentGatewayHttpAdapter {

  /**
   * @param {object}       opts
   * @param {object}       opts.agentGateway - AgentGateway instance.
   * @param {number}       opts.port
   * @param {string}       [opts.host='0.0.0.0']
   * @param {string}       [opts.pathPrefix=''] - e.g. '/a2a'
   * @param {string}       [opts.swaggerSpecPath]  - Absolute path to http.openapi.yaml. Defaults to <__dirname>/http.openapi.yaml.
   * @param {boolean}      [opts.swaggerEnabled=true] - Set false to disable /swagger and /swagger.json.
   */
  constructor({ agentGateway, port, host = '0.0.0.0', pathPrefix = '', swaggerSpecPath, swaggerEnabled = true }) {
    this._gateway        = agentGateway;
    this._port           = port;
    this._host           = host;
    this._prefix         = pathPrefix;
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
      method:  'POST',
      path:    `${p}/connections`,
      handler: async (request, h) => {
        try {
          await this._gateway.addConnection(request.payload || {});
          return h.response({ added: true }).code(201);
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── GET /connections ─────────────────────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/connections`,
      handler: async (request, h) => {
        try {
          const names = await this._gateway.listConnectionNames();
          return h.response({ connections: names });
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── GET /connections/{connectionName} ────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/connections/{connectionName}`,
      handler: async (request, h) => {
        try {
          const connection = await this._gateway.getConnection(request.params.connectionName);
          if (!connection) return h.response({ error: `Connection "${request.params.connectionName}" not found` }).code(404);
          return h.response(connection);
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') ? 404 : 500
          );
        }
      }
    });

    // ── PUT /connections/{connectionName} ────────────────────────────────────
    this._server.route({
      method:  'PUT',
      path:    `${p}/connections/{connectionName}`,
      handler: async (request, h) => {
        try {
          const payload = { ...request.payload, name: request.params.connectionName };
          await this._gateway.updateConnection(payload);
          return h.response({ updated: true });
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') ? 404 : 500
          );
        }
      }
    });

    // ── DELETE /connections/{connectionName} ─────────────────────────────────
    this._server.route({
      method:  'DELETE',
      path:    `${p}/connections/{connectionName}`,
      handler: async (request, h) => {
        try {
          await this._gateway.removeConnection(request.params.connectionName);
          return h.response({ removed: true });
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') ? 404 : 500
          );
        }
      }
    });

    // ── POST /agents/register ────────────────────────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/agents/register`,
      handler: async (request, h) => {
        try {
          await this._gateway.register(request.payload || {});
          return h.response({ registered: true }).code(201);
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── GET /agents ──────────────────────────────────────────────────────────
    // opts.connection is required by AgentGateway.listCards
    this._server.route({
      method:  'GET',
      path:    `${p}/agents`,
      handler: async (request, h) => {
        try {
          const opts = {};
          if (request.query.connection) opts.connection = request.query.connection;
          if (request.query.cursor)     opts.cursor     = request.query.cursor;
          if (request.query.limit)      opts.limit      = parseInt(request.query.limit);
          const result = await this._gateway.listCards(opts);
          return h.response(result);
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── GET /agents/search ───────────────────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/agents/search`,
      handler: async (request, h) => {
        try {
          const opts = {};
          if (request.query.connection)  opts.connection  = request.query.connection;
          if (request.query.name)        opts.name        = request.query.name;
          if (request.query.description) opts.description = request.query.description;
          if (request.query.skill)       opts.skill       = request.query.skill;
          if (request.query.limit)       opts.limit       = parseInt(request.query.limit);
          if (request.query.offset)      opts.offset      = parseInt(request.query.offset);
          if (request.query.view)        opts.view        = request.query.view;
          const result = await this._gateway.searchCards(opts);
          return h.response(result);
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── GET /agents/{agentName} ──────────────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/agents/{agentName}`,
      handler: async (request, h) => {
        try {
          const card = await this._gateway.getCard(request.params.agentName);
          return h.response(card).type('application/json');
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') || err.message.includes('not registered') ? 404 : 500
          );
        }
      }
    });

    // ── POST /agents/{agentName}/welcome ─────────────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/agents/{agentName}/welcome`,
      handler: async (request, h) => {
        try {
          const { skill, data } = request.payload || {};
          const result = await this._gateway.welcome(
            request.params.agentName, skill, data || {}
          );
          return h.response({ welcome: result });
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not registered') ? 404 : 500
          );
        }
      }
    });

    // ── GET /skills/search ───────────────────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/skills/search`,
      handler: async (request, h) => {
        try {
          const opts = {};
          if (request.query.connection)      opts.connection      = request.query.connection;
          if (request.query.cardName)        opts.cardName        = request.query.cardName;
          if (request.query.cardDescription) opts.cardDescription = request.query.cardDescription;
          if (request.query.id)              opts.id              = request.query.id;
          if (request.query.name)            opts.name            = request.query.name;
          if (request.query.description)     opts.description     = request.query.description;
          if (request.query.limit)           opts.limit           = parseInt(request.query.limit);
          if (request.query.offset)          opts.offset          = parseInt(request.query.offset);
          if (request.query.view)            opts.view            = request.query.view;
          const result = await this._gateway.searchSkills(opts);
          return h.response(result);
        } catch (err) {
          return h.response({ error: err.message }).code(500);
        }
      }
    });

    // ── POST /{agentName}/tasks/send ─────────────────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/{agentName}/tasks/send`,
      handler: async (request, h) => {
        try {
          const task = await this._gateway.sendTask(request.params.agentName, request.payload || {});
          return h.response(task).code(202);
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not registered') ? 404 : 500
          );
        }
      }
    });

    // ── GET /{agentName}/tasks/{taskId} ──────────────────────────────────────
    this._server.route({
      method:  'GET',
      path:    `${p}/{agentName}/tasks/{taskId}`,
      handler: async (request, h) => {
        try {
          const { agentName, taskId } = request.params;
          const task = await this._gateway.getTask(agentName, taskId);
          return h.response(task);
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') || err.message.includes('not registered') ? 404 : 500
          );
        }
      }
    });

    // ── POST /{agentName}/tasks/{taskId}/cancel ──────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/{agentName}/tasks/{taskId}/cancel`,
      handler: async (request, h) => {
        try {
          const { agentName, taskId } = request.params;
          const task = await this._gateway.cancelTask(agentName, taskId);
          return h.response(task);
        } catch (err) {
          const code = err.message.includes('not found')        ? 404
                     : err.message.includes('not registered')   ? 404
                     : err.message.includes('already in state') ? 409
                     : 500;
          return h.response({ error: err.message }).code(code);
        }
      }
    });

    // ── DELETE /{agentName}/tasks/{taskId} ───────────────────────────────────
    this._server.route({
      method:  'DELETE',
      path:    `${p}/{agentName}/tasks/{taskId}`,
      handler: async (request, h) => {
        try {
          const { agentName, taskId } = request.params;
          await this._gateway.deleteTask(agentName, taskId);
          return h.response({ deleted: true });
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') || err.message.includes('not registered') ? 404 : 500
          );
        }
      }
    });

    // ── POST /{agentName}/tasks/{taskId}/reply ───────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/{agentName}/tasks/{taskId}/reply`,
      handler: async (request, h) => {
        try {
          const { agentName, taskId } = request.params;
          const task = await this._gateway.replyTask(agentName, taskId, request.payload || {});
          return h.response(task).code(202);
        } catch (err) {
          const code = err.message.includes('not found')             ? 404
                     : err.message.includes('not registered')        ? 404
                     : err.message.includes('not waiting for input') ? 409
                     : err.message.includes('already in state')      ? 409
                     : 500;
          return h.response({ error: err.message }).code(code);
        }
      }
    });

    // ── POST /{agentName}/tasks/{taskId}/fail ────────────────────────────────
    this._server.route({
      method:  'POST',
      path:    `${p}/{agentName}/tasks/{taskId}/fail`,
      handler: async (request, h) => {
        try {
          const { agentName, taskId } = request.params;
          const { message } = request.payload || {};
          const task = await this._gateway.failTask(agentName, taskId, message);
          return h.response(task);
        } catch (err) {
          return h.response({ error: err.message }).code(
            err.message.includes('not found') || err.message.includes('not registered') ? 404 : 500
          );
        }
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
  <title>AgentGateway — API Docs</title>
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