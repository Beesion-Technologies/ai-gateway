// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AiGatewayHttpAdapter');
const SafeServer = require('../SafeServer.js');

const path = require('path');
const yaml = require('js-yaml');   // npm i js-yaml

const { PassThrough } = require('stream');
const Hapi = require('@hapi/hapi');
const OpenAi = require('./openai/OpenAiChatCompletions.js');
const OpenAiEmbeddings = require('./openai/OpenAiEmbeddings.js');
const Anthropic = require('./anthropic/AnthropicMessages.js');
const OpenAiAudio = require('./openai/OpenAiAudio.js');
const OpenAiImages = require('./openai/OpenAiImages.js');
const OpenAiSpeech = require('./openai/OpenAiSpeech.js');
const BeesionLegacy = require('./legacy/BeesionLegacy.js');
const OpenAiResponses = require('./openai/OpenAiResponses.js');
const IdentityResolver = require('../../../application/helper/IdentityResolver.js');
const HapiRequestContext = require('../HapiRequestContext.js');
const RequestContext = require('../../../application/helper/RequestContext.js');
const CallerCredentials = require('../../../application/helper/CallerCredentials.js');
const TransportSecurity = require('../TransportSecurity.js');

/**
 * AiGatewayHttpAdapter — Hapi.js HTTP server exposing AiGateway.
 *
 * MCP endpoints:
 *   POST   {prefix}/mcp/connections
 *   GET    {prefix}/mcp/connections
 *   GET    {prefix}/mcp/connections/{connectionName}
 *   PUT    {prefix}/mcp/connections/{connectionName}
 *   DELETE {prefix}/mcp/connections/{connectionName}
 *   GET    {prefix}/mcp/adapters
 *   POST   {prefix}/mcp/services
 *   GET    {prefix}/mcp/connections/{connectionName}/tools
 *   GET    {prefix}/mcp/tools/{toolName}
 *   POST   {prefix}/mcp/tools/{toolName}/call
 *   GET    {prefix}/mcp/tools/search
 *   GET    {prefix}/mcp/connections/{connectionName}/resources
 *   POST   {prefix}/mcp/resources/read
 *   GET    {prefix}/mcp/resources/search
 *   GET    {prefix}/mcp/connections/{connectionName}/prompts
 *   POST   {prefix}/mcp/prompts/{promptName}/get
 *   GET    {prefix}/mcp/prompts/search
 *
 * A2A endpoints:
 *   POST   {prefix}/a2a/connections
 *   GET    {prefix}/a2a/connections
 *   GET    {prefix}/a2a/connections/{connectionName}
 *   PUT    {prefix}/a2a/connections/{connectionName}
 *   DELETE {prefix}/a2a/connections/{connectionName}
 *   GET    {prefix}/a2a/adapters
 *   POST   {prefix}/a2a/agents/register
 *   POST   {prefix}/a2a/agents/publish                    (agent server → registry)
 *   DELETE {prefix}/a2a/agents/{agentName}
 *   POST   {prefix}/a2a/connections/{connectionName}/refresh
 *   GET    {prefix}/a2a/agents
 *   GET    {prefix}/a2a/agents/search
 *   GET    {prefix}/a2a/agents/{agentName}
 *   POST   {prefix}/a2a/agents/{agentName}/welcome
 *   GET    {prefix}/a2a/skills/search
 *   POST   {prefix}/a2a/{agentName}/tasks/send
 *   GET    {prefix}/a2a/{agentName}/tasks/{taskId}
 *   POST   {prefix}/a2a/{agentName}/tasks/{taskId}/cancel
 *   DELETE {prefix}/a2a/{agentName}/tasks/{taskId}
 *   POST   {prefix}/a2a/{agentName}/tasks/{taskId}/reply
 *   POST   {prefix}/a2a/{agentName}/tasks/{taskId}/fail
 *   GET    {prefix}/a2a/tasks/{taskId}/trace
 *   GET    {prefix}/a2a/tasks/{taskId}/trace-complete
 *   DELETE {prefix}/a2a/tasks/{taskId}/trace
 *   POST   {prefix}/a2a/authorization/load
 *   POST   {prefix}/a2a/authorization/roles
 *   GET    {prefix}/a2a/authorization/roles
 *   GET    {prefix}/a2a/authorization/roles/{roleName}
 *   PUT    {prefix}/a2a/authorization/roles/{roleName}
 *   DELETE {prefix}/a2a/authorization/roles/{roleName}
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/tools
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/skills
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/resources
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/prompts
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/grants
 *   GET    {prefix}/a2a/authorization/roles/{roleName}/check?kind=&name=
 *   GET    {prefix}/a2a/authorization/grant-options?permission=&role=
 *   POST   {prefix}/a2a/authorization/permissions
 *   GET    {prefix}/a2a/authorization/permissions
 *   GET    {prefix}/a2a/authorization/permissions/{permissionName}
 *   PUT    {prefix}/a2a/authorization/permissions/{permissionName}
 *   DELETE {prefix}/a2a/authorization/permissions/{permissionName}
 *   GET    {prefix}/a2a/authorization/check/tool/{toolName}
 *   GET    {prefix}/a2a/authorization/check/skill/{skillName}
 *   GET    {prefix}/a2a/approvals
 *   GET    {prefix}/a2a/approvals/{approvalId}
 *   POST   {prefix}/a2a/approvals/{approvalId}/approve
 *   POST   {prefix}/a2a/approvals/{approvalId}/reject
 *   POST   {prefix}/a2a/conversations
 *   GET    {prefix}/a2a/conversations/search
 *   GET    {prefix}/a2a/conversations/{id}
 *   DELETE {prefix}/a2a/conversations/{id}
 *   GET    {prefix}/a2a/conversations/{id}/traces
 *   GET    {prefix}/a2a/conversations/code/{code}
 *   POST   {prefix}/a2a/conversations/exchanges
 *   GET    {prefix}/a2a/conversations/exchanges/search
 *   GET    {prefix}/a2a/conversations/exchanges/{exchangeId}
 *   DELETE {prefix}/a2a/conversations/exchanges/{exchangeId}
 *   POST   {prefix}/a2a/conversations/exchanges/{exchangeId}/trace
 *   GET    {prefix}/a2a/conversations/exchanges/{exchangeId}/trace
 *   DELETE {prefix}/a2a/conversations/exchanges/{exchangeId}/trace
 *   GET    {prefix}/a2a/tasks/{taskId}/exchange-traces
 *
 * LLM endpoints (raw passthrough to LlmProvider — no AgentPipeline handlers,
 * no role-based authorization; use /a2a/{agentName}/tasks/send instead when
 * those must apply):
 *   POST   {prefix}/llm/call
 *   GET    {prefix}/usage/records               (?from&to&username&tenantId&model&status&taskId&correlationId&limit&cursor; own records unless security.usageAdminRoles)
 *   GET    {prefix}/usage/records/{id}
 *   GET    {prefix}/usage/summary                (?groupBy=tenantId,model&from&to&…; own usage unless security.usageAdminRoles)
 *   GET    {prefix}/usage/export                 (?format=csv|json + same params; attachment)
 *   GET    {prefix}/me/usage                     (the caller's own summary)
 *   GET    {prefix}/me/conversations             (conversation memory: the caller's sessions)
 *   DELETE {prefix}/me/conversations/{sessionId}
 *   GET    {prefix}/finops/limits                — budgets/quotas
 *   GET|PUT|DELETE {prefix}/finops/limits/{id}  — PUT/DELETE: security.finopsAdminRoles
 *   GET    {prefix}/finops/limits/{id}/status    (?scopeId= for per-tenant/user/… limits)
 *   POST   {prefix}/v1/chat/completions         (OpenAI-compatible, LLM resolved from `model`; stream: true supported; ?debug=true adds `gateway`)
 *   POST   {prefix}/v1/embeddings               (OpenAI-compatible; model of `type: embedding` in its card)
 *   POST   {prefix}/v1/audio/transcriptions     (OpenAI-compatible, multipart; model of `type: audio`)
 *   POST   {prefix}/v1/images/generations       (OpenAI-compatible; model of `type: image`)
 *   POST   {prefix}/v1/audio/speech             (OpenAI-compatible text-to-speech; model of `type: speech`; binary reply)
 *   POST   {prefix}/completions · /audio/transcription · /text/speech   (Beesion legacy contract, DEPRECATED — compatibility.beesionLegacy;
 *          also /v1/chat/completions, /v1/audio/transcriptions, /v1/audio/speech when the query has ?providerId)
 *   POST   {prefix}/v1/responses                (OpenAI Responses API, stateless; stream: true supported)
 *   POST   {prefix}/v1/files · GET /v1/files[/{id}[/content]] · DELETE /v1/files/{id}   (Batch API input/output files, JSONL)
 *   POST   {prefix}/v1/batches · GET /v1/batches[/{id}] · POST /v1/batches/{id}/cancel     (OpenAI Batch API)
 *   POST   {prefix}/v1/messages                 (Anthropic Messages API; any LLM, from `model`; stream: true supported)
 *   POST   {prefix}/v1/messages/count_tokens    (Anthropic; local estimate)
 *   GET    {prefix}/v1/models                   (OpenAI-compatible, every model visible to the caller)
 *   GET    {prefix}/v1/models/{model}           (OpenAI-compatible)
 *   GET    {prefix}/llm/providers
 *   GET    {prefix}/llm/providers/{id}
 *   GET    {prefix}/llm/providers/{id}/models
 *   PUT    {prefix}/llm/providers/{id}/models/{model}   — payload {name?, description?, default?}; security.llmModelAdminRoles
 *   DELETE {prefix}/llm/providers/{id}/models/{model}
 *   GET    {prefix}/llm/prices                              — current price of every priced model
 *   GET    {prefix}/llm/providers/{id}/prices/{model}       — price history + current
 *   PUT    {prefix}/llm/providers/{id}/prices/{model}       — payload {input, output, cacheWrite?, cacheRead?, effectiveFrom?}; security.finopsAdminRoles
 *
 * Tenant/Account endpoints (only functional when persistence.usecases.tenant/
 * account are configured — see GatewayFactory):
 *   POST   {prefix}/tenants                         — payload {name, description?}
 *   GET    {prefix}/tenants                         — each with accountCount, userCount, llmCount
 *   GET    {prefix}/tenants/{tenantId}
 *   PUT    {prefix}/tenants/{tenantId}              — payload {name, description?}
 *   DELETE {prefix}/tenants/{tenantId}
 *   GET    {prefix}/tenants/{tenantId}/llms
 *   PUT    {prefix}/tenants/{tenantId}/llms/{adapterId}   — payload {apiKey, plan?}; plan is a purely informational tier label (e.g. 'free'/'paid')
 *   PUT    {prefix}/tenants/{tenantId}/llms/{adapterId}/status — payload {enabled}; keeps the API key
 *   DELETE {prefix}/tenants/{tenantId}/llms/{adapterId}
 *   POST   {prefix}/tenants/{tenantId}/llms/{adapterId}/keys            — payload {apiKey, weight?, label?}; one more key (load balancing)
 *   PUT    {prefix}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}/status — payload {enabled}
 *   DELETE {prefix}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}
 *   PUT    {prefix}/tenants/{tenantId}/domains
 *   POST   {prefix}/tenants/{tenantId}/accounts
 *   GET    {prefix}/tenants/{tenantId}/accounts
 *   GET    {prefix}/accounts/by-username/{username}
 *   GET    {prefix}/accounts/{accountId}
 *   DELETE {prefix}/accounts/{accountId}
 *   PUT    {prefix}/accounts/{accountId}/llms/{adapterId}/limits   (DELETE removes them)
 *   GET    {prefix}/accounts/{accountId}/users
 *   POST   {prefix}/accounts/{accountId}/users
 *   DELETE {prefix}/accounts/{accountId}/users/{username}
 *   PUT    {prefix}/accounts/{accountId}/users/{username}/roles    — payload {roles: [...]}; security.userRoleAdminRoles, never with an API key
 *   PUT    {prefix}/accounts/{accountId}/users/{username}/apikey
 *   POST   {prefix}/accounts/{accountId}/users/{username}/apikey   (generates one, returned once)
 *   GET    {prefix}/me/apikey                                       (the caller's own personal API key)
 */
/** 404 like OpenAI's when a model exists but not for this endpoint. */
const article = (word) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

function wrongModelType(model, why) {
  return Object.assign(new Error(`The model "${model}" is ${why}.`), { httpStatus: 404, code: 'model_not_found', param: 'model' });
}

module.exports = class AiGatewayHttpAdapter {

  /**
 * @param {object} opts
 * @param {object} opts.aiGateway                      - AiGateway instance.
 * @param {number} opts.port
 * @param {string} [opts.host='0.0.0.0']
 * @param {string} [opts.pathPrefix='']                - e.g. '/api'
 * @param {object} [opts.authenticationService=null]   - Auth A adapter.
 * @param {object} [opts.sessionService=null]          - Shared SessionService instance.
 * @param {string} [opts.swaggerSpecPath]              - Absolute path to openapi.yaml. Defaults to <__dirname>/openapi.yaml.
 * @param {boolean} [opts.swaggerEnabled=true]         - Set false to disable /swagger and /swagger.json.
 */
  constructor({ aiGateway, port, host = '0.0.0.0', pathPrefix = '', authenticationService = null, sessionService = null, swaggerSpecPath, swaggerEnabled = true, networkGuard = null, tls = null }) {
    this._networkGuard          = networkGuard;   // IP allow-lists
    this._tls                   = tls;            // TLS / mTLS options (TransportSecurity.tlsOptions)
    this._ai                    = aiGateway;
    this._port                  = port;
    this._host                  = host;
    this._prefix                = (pathPrefix || '').replace(/\/+$/, '');
    this._authenticationService = authenticationService;
    this._sessionService        = sessionService;
    this._swaggerEnabled        = swaggerEnabled;
    this._swaggerSpecPath       = swaggerSpecPath || path.join(__dirname, 'http.openapi.yaml');
    this._server             = null;
    this._identityResolver      = new IdentityResolver();
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    // X-Api-Key on top of hapi's default CORS headers: browsers (e.g. the management UI's LLM test)
    // call /v1/… with a personal API key, like an external system (account-apikey adapter).
    this._server = Hapi.server({ port: this._port, host: this._host, ...(this._tls ? { tls: this._tls } : {}), routes: { payload: { maxBytes: SafeServer.MAX_MESSAGE_BYTES }, cors: { additionalHeaders: ['X-Api-Key', 'X-Request-Id', 'X-Gateway-Cache', 'X-Session-Id', 'X-Parent-Session-Id', 'X-Memory-Top-K'], exposedHeaders: ['X-Request-Id', 'X-Gateway-Cache', 'X-Gateway-Model', 'X-Gateway-Provider'] } } });
    // Correlation id per request (X-Request-Id in/out) — must precede every route().
    HapiRequestContext.install(this._server, { transport: 'http' });
    SafeServer.setTimeouts(this._server.listener); // longer than a balancer's idle time (60 s), or it reuses a closed connection
    this._registerAuth();
    this._registerRoutes();
    await this._server.start();
    log.info(`listening on ${this._server.info.uri}${this._prefix}`);
  }

  async stop() { if (this._server) await this._server.stop(); }

  // ─── Routes ────────────────────────────────────────────────────────────────

  _registerRoutes() {
    const p = this._prefix;

    // ── MCP: connections ─────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/mcp/connections`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpAddConnection(req.payload || {}, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/connections`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpListConnectionNames(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpGetConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/mcp/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpUpdateConnection({ ...req.payload, name: req.params.connectionName }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/mcp/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpRemoveConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/mcp/connections/{connectionName}/refresh`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpRefreshConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/transports`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpListTransportNames(this._metadata(req)))
    });

    // ── MCP: RestServer ───────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/mcp/services`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpRestServerRegisterService(req.payload || {}), 201)
    });

    // ── MCP: tools ───────────────────────────────────────────────────────────
    // connectionName is required — passed as path param, forwarded as first arg
    this._server.route({
      method: 'GET', path: `${p}/mcp/connections/{connectionName}/tools`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpListTools(req.params.connectionName, this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/tools/{toolName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpGetTool(req.params.toolName, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/mcp/tools/{toolName}/call`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpCallTool(req.params.toolName, req.payload?.arguments || req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/tools/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpSearchTools(this._clean(req.query), this._metadata(req)))
    });

    // ── MCP: resources ────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/connections/{connectionName}/resources`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpListResources(req.params.connectionName, this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/mcp/resources/read`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpReadResource(req.payload?.uri, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/resources/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpSearchResources(this._clean(req.query), this._metadata(req)))
    });

    // ── MCP: prompts ──────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/mcp/connections/{connectionName}/prompts`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpListPrompts(req.params.connectionName, this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/mcp/prompts/{promptName}/get`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.mcpGetPrompt(req.params.promptName, req.payload?.arguments || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/mcp/prompts/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.mcpSearchPrompts(this._clean(req.query), this._metadata(req)))
    });

    // ── A2A: connections ─────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/connections`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aAddConnection(req.payload || {}, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/connections`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListConnectionNames(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/a2a/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aUpdateConnection({ ...req.payload, name: req.params.connectionName }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/connections/{connectionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRemoveConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/adapters`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListTransportNames(this._metadata(req)))
    });

    // ── A2A: agents ───────────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/connections/{connectionName}/agents/register`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aRegister(req.params.connectionName, req.payload || {}, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/connections/{connectionName}/refresh`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRefreshConnection(req.params.connectionName, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/agents/publish`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aPublishAgents(req.payload?.connectionName, req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/agents/register`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRegister(req.payload?.connectionName, req.payload, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/agents`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListCards(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/agents/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aSearchCards(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/agents/{agentName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetCard(req.params.agentName, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/agents/{agentName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aUnregister(req.params.agentName, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/agents/{agentName}/welcome`,
      handler: async (req, h) => this._handle(h, () => {
        const { skill, data } = req.payload || {};
        return this._ai.a2aWelcome(req.params.agentName, skill, data || {});
      })
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/skills/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aSearchSkills(this._clean(req.query), this._metadata(req)))
    });

    // ── A2A: tasks ────────────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/{agentName}/tasks/send`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aSendTask(req.params.agentName, req.payload || {}, this._metadata(req)), 202)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/{agentName}/tasks/{taskId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aGetTask(req.params.agentName, req.params.taskId, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/{agentName}/tasks/{taskId}/cancel`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aCancelTask(req.params.agentName, req.params.taskId, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/{agentName}/tasks/{taskId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aDeleteTask(req.params.agentName, req.params.taskId, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/{agentName}/tasks/{taskId}/reply`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aReplyTask(req.params.agentName, req.params.taskId, req.payload || {}, this._metadata(req)), 202)
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/{agentName}/tasks/{taskId}/fail`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aFailTask(req.params.agentName, req.params.taskId, req.payload?.message || '', this._metadata(req)))
    });

    // ── A2A: trace ────────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/a2a/tasks/{taskId}/trace`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetTrace(req.params.taskId, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/tasks/{taskId}/trace-complete`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetTraceComplete(req.params.taskId, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/tasks/{taskId}/trace`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aDeleteTrace(req.params.taskId, this._metadata(req)))
    });

    // ── A2A: authorization ────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/authorization/load`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aLoadAuthorization(req.payload || {}, this._metadata(req)))
    });

    this._server.route({
      method: 'POST', path: `${p}/a2a/authorization/roles`,
      handler: async (req, h) => this._handle(h, () => {
        const { name, extends: ext, permissions } = req.payload || {};
        return this._ai.a2aAddRole(name, { extends: ext, permissions }, this._metadata(req));
      }, 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListRoles(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/a2a/authorization/roles/{roleName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aUpdateRole({ ...req.payload, name: req.params.roleName }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/authorization/roles/{roleName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aDeleteRole(req.params.roleName, this._metadata(req)))
    });

    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/tools`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListToolsForRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/skills`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListSkillsForRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/resources`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListResourcesForRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/prompts`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListPromptsForRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/grants`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListGrantsForRole(req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/roles/{roleName}/check`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aCheckGrant({ role: req.params.roleName, kind: req.query.kind, name: req.query.name }, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/grant-options`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aListGrantOptions({ permission: req.query.permission, role: req.query.role, patterns: String(req.query.patterns) !== 'false' }, this._metadata(req)))
    });

    this._server.route({
      method: 'POST', path: `${p}/a2a/authorization/permissions`,
      handler: async (req, h) => this._handle(h, () => {
        const { name, ...permission } = req.payload || {};
        return this._ai.a2aAddPermission(name, permission, this._metadata(req));
      }, 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/permissions`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListPermissions(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/permissions/{permissionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetPermission(req.params.permissionName, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/a2a/authorization/permissions/{permissionName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aUpdatePermission({ ...req.payload, name: req.params.permissionName }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/authorization/permissions/{permissionName}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aDeletePermission(req.params.permissionName, this._metadata(req)))
    });

    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/check/tool/{toolName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aIsToolAllowed(req.params.toolName, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/authorization/check/skill/{skillName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.a2aIsSkillAllowed(req.params.skillName, this._metadata(req)))
    });

    // ── A2A: approval gate ────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/a2a/approvals`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetPendingApprovals(req.query.approvedBy, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/approvals/{approvalId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetApproval(req.params.approvalId, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/approvals/{approvalId}/approve`,
      handler: async (req, h) => this._handle(h, () => {
        const { reviewedBy, reviewNote } = req.payload || {};
        return this._ai.a2aApproveTask(req.params.approvalId, reviewedBy, reviewNote);
      })
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/approvals/{approvalId}/reject`,
      handler: async (req, h) => this._handle(h, () => {
        const { reviewedBy, reviewNote } = req.payload || {};
        return this._ai.a2aRejectTask(req.params.approvalId, reviewedBy, reviewNote);
      })
    });

    // ── A2A: conversations ────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/conversations`,
      handler: async (req, h) => this._handle(h, () => {
        const { username, agentName, skill, code } = req.payload || {};
        return this._ai.a2aCreateConversation(username, agentName, skill, code);
      }, 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aSearchConversations(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetConversation(req.params.id, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/conversations/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRemoveConversation(req.params.id, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/code/{code}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetConversationByCode(req.params.code, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/a2a/conversations/exchanges`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aInsertExchange(req.payload || {}, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/exchanges/search`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aSearchExchanges(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/exchanges/{exchangeId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetExchange(req.params.exchangeId, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/conversations/exchanges/{exchangeId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRemoveExchange(req.params.exchangeId, this._metadata(req)))
    });

    // ── A2A: conversations — exchange trace ─────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/a2a/conversations/exchanges/{exchangeId}/trace`,
      handler: async (req, h) => this._handle(h, () => {
        const { conversationId, taskId, trace } = req.payload || {};
        return this._ai.a2aSaveExchangeTrace({ exchangeId: req.params.exchangeId, conversationId, taskId, trace }, this._metadata(req));
      }, 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/exchanges/{exchangeId}/trace`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aGetExchangeTrace(req.params.exchangeId, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/a2a/conversations/exchanges/{exchangeId}/trace`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aRemoveExchangeTrace(req.params.exchangeId, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/conversations/{id}/traces`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListExchangeTracesByConversationId(req.params.id, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/a2a/tasks/{taskId}/exchange-traces`,
      handler: async (req, h) => this._handle(h, () => this._ai.a2aListExchangeTracesByTaskId(req.params.taskId, this._metadata(req)))
    });

    // ── Tenants ───────────────────────────────────────────────────────────────
    // Only functional when persistence.usecases.tenant/account are configured
    // (see GatewayFactory) — otherwise the facade methods below throw
    // "Tenant/Account service not configured".
    this._server.route({
      method: 'POST', path: `${p}/tenants`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantCreate(req.payload?.name, req.payload?.description ?? '', this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/tenants`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantList(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/tenants/{tenantId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantGet(req.params.tenantId, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantUpdate(req.params.tenantId, { name: req.payload?.name, description: req.payload?.description ?? '' }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/tenants/{tenantId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantRemove(req.params.tenantId, this._metadata(req)))
    });

    // ── Tenants: LLMs ─────────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/tenants/{tenantId}/llms`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantListLlms(req.params.tenantId, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlm(req.params.tenantId, req.params.adapterId, req.payload?.apiKey, req.payload?.plan ?? null, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}/status`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlmEnabled(req.params.tenantId, req.params.adapterId, req.payload?.enabled === true, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/tenants/{tenantId}/llms/{adapterId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantRemoveLlm(req.params.tenantId, req.params.adapterId, this._metadata(req)))
    });
    // Several API keys per LLM (load balancing): the key set with PUT …/llms/{adapterId} is "default".
    this._server.route({
      method: 'POST', path: `${p}/tenants/{tenantId}/llms/{adapterId}/keys`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantAddLlmKey(req.params.tenantId, req.params.adapterId, req.payload?.apiKey, { weight: req.payload?.weight ?? 1, label: req.payload?.label ?? null, region: req.payload?.region ?? null, baseUrl: req.payload?.baseUrl ?? null }, this._metadata(req)), 201)
    });
    // Data residency: the region of a key ("default" included) and the Tenant's allowed regions.
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}/base-url`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlmKeyBaseUrl(req.params.tenantId, req.params.adapterId, req.params.keyId, req.payload?.baseUrl ?? null, this._metadata(req)))
    });
    // How much the Tenant may use of an LLM (TenantLlmLimiter): RPM/TPM, the LLM's total and per model.
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}/limits`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlmLimits(req.params.tenantId, req.params.adapterId, req.payload ?? null, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/tenants/{tenantId}/llms/{adapterId}/limits`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantClearLlmLimits(req.params.tenantId, req.params.adapterId, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}/region`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlmKeyRegion(req.params.tenantId, req.params.adapterId, req.params.keyId, req.payload?.region ?? null, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/residency`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetResidency(req.params.tenantId, { regions: req.payload?.regions }, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/tenants/{tenantId}/residency`,
      handler: async (req, h) => this._handle(h, () => this._ai.tenantClearResidency(req.params.tenantId, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}/status`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetLlmKeyEnabled(req.params.tenantId, req.params.adapterId, req.params.keyId, req.payload?.enabled === true, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/tenants/{tenantId}/llms/{adapterId}/keys/{keyId}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantRemoveLlmKey(req.params.tenantId, req.params.adapterId, req.params.keyId, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/tenants/{tenantId}/domains`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.tenantSetDomains(req.params.tenantId, req.payload?.domains ?? [], this._metadata(req)))
    });

    // ── Accounts ──────────────────────────────────────────────────────────────
    this._server.route({
      method: 'POST', path: `${p}/tenants/{tenantId}/accounts`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountCreate(req.params.tenantId, req.payload?.name, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'GET', path: `${p}/tenants/{tenantId}/accounts`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountListByTenant(req.params.tenantId, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/accounts/by-username/{username}`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountGetByUsername(req.params.username, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/accounts/{accountId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountGet(req.params.accountId, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/accounts/{accountId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountRemove(req.params.accountId, this._metadata(req)))
    });
    // How much the Account may use of an LLM (TenantLlmLimiter), on top of its Tenant's limit.
    this._server.route({
      method: 'PUT', path: `${p}/accounts/{accountId}/llms/{adapterId}/limits`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountSetLlmLimits(req.params.accountId, req.params.adapterId, req.payload ?? null, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/accounts/{accountId}/llms/{adapterId}/limits`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountClearLlmLimits(req.params.accountId, req.params.adapterId, this._metadata(req)))
    });

    // ── Accounts: users ───────────────────────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/accounts/{accountId}/users`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountListUsers(req.params.accountId, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/accounts/{accountId}/users`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountAddUser(req.params.accountId, req.payload?.username, req.payload?.apikey, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'DELETE', path: `${p}/accounts/{accountId}/users/{username}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountRemoveUser(req.params.accountId, req.params.username, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/accounts/{accountId}/users/{username}/roles`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountListUserRoles(req.params.accountId, req.params.username, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/accounts/{accountId}/users/{username}/roles`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountAddUserRoles(req.params.accountId, req.params.username, req.payload?.roles, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/accounts/{accountId}/users/{username}/roles/{roleName}`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountRemoveUserRole(req.params.accountId, req.params.username, req.params.roleName, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/accounts/{accountId}/users/{username}/roles`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountSetUserRoles(req.params.accountId, req.params.username, req.payload?.roles, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/accounts/{accountId}/users/{username}/apikey`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountAddUser(req.params.accountId, req.params.username, req.payload?.apikey, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/accounts/{accountId}/users/{username}/apikey`,
      handler: async (req, h) => this._handle(h, () =>
        this._ai.accountGenerateApiKey(req.params.accountId, req.params.username, this._metadata(req)))
    });

    // What a user, one of their API keys, or the caller may use, and through which role and permission.
    this._server.route({ method: 'GET', path: `${p}/accounts/{accountId}/users/{username}/access`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountListAccess(req.params.accountId, req.params.username, req.query, this._metadata(req))) });
    this._server.route({ method: 'GET', path: `${p}/me/access`,
      handler: async (req, h) => this._handle(h, () => this._ai.meListAccess(req.query, this._metadata(req))) });

    // Managed API keys (several per user, expiry, scopes, rotation).
    const keyOpts = (req) => ({ name: req.payload?.name, expiresAt: req.payload?.expiresAt, expiresInDays: req.payload?.expiresInDays, scopes: req.payload?.scopes, roles: req.payload?.roles });
    const grace = (req) => (req.query?.graceSeconds !== undefined ? { graceSeconds: Number(req.query.graceSeconds) } : {});
    this._server.route({ method: 'GET', path: `${p}/accounts/{accountId}/users/{username}/apikeys`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountListApiKeys(req.params.accountId, req.params.username, this._metadata(req))) });
    this._server.route({ method: 'POST', path: `${p}/accounts/{accountId}/users/{username}/apikeys`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountCreateApiKey(req.params.accountId, req.params.username, keyOpts(req), this._metadata(req)), 201) });
    this._server.route({ method: 'DELETE', path: `${p}/accounts/{accountId}/users/{username}/apikeys/{keyId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountRevokeApiKey(req.params.accountId, req.params.username, req.params.keyId, this._metadata(req))) });
    this._server.route({ method: 'POST', path: `${p}/accounts/{accountId}/users/{username}/apikeys/{keyId}/rotate`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountRotateApiKey(req.params.accountId, req.params.username, req.params.keyId, grace(req), this._metadata(req))) });
    this._server.route({ method: 'GET', path: `${p}/me/apikeys`,
      handler: async (req, h) => this._handle(h, () => this._ai.meListApiKeys(this._metadata(req))) });
    this._server.route({ method: 'POST', path: `${p}/me/apikeys`,
      handler: async (req, h) => this._handle(h, () => this._ai.meCreateApiKey(keyOpts(req), this._metadata(req)), 201) });
    this._server.route({ method: 'DELETE', path: `${p}/me/apikeys/{keyId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.meRevokeApiKey(req.params.keyId, this._metadata(req))) });
    this._server.route({ method: 'POST', path: `${p}/me/apikeys/{keyId}/rotate`,
      handler: async (req, h) => this._handle(h, () => this._ai.meRotateApiKey(req.params.keyId, grace(req), this._metadata(req))) });

    // ── LLM ───────────────────────────────────────────────────────────────────
    // Raw passthrough to LlmProvider — no AgentPipeline handlers, no role-based
    // authorization (same as the 'llm.call' RPC method on the WS/Stdio/HttpSse
    // dispatcher, see AiGatewayDispatcher.js). Use POST /a2a/{agentName}/tasks/send
    // instead when pipeline handlers or authorization must apply.
    this._server.route({
      method: 'POST', path: `${p}/llm/call`,
      handler: async (req, h) => {
        const cache = this._cacheControl(req);
        const served = {};
        const response = await this._handle(h, () => this._ai.llmCall(this._withMemory(req, req.payload || {}), this._metadata(req), { debug: req.query?.debug === 'true', cache, served }));
        return this._withGatewayHeaders(response, cache, served);
      }
    });

    // ── FinOps limits (budgets / quotas) ─────────────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/finops/limits`,
      handler: async (req, h) => this._handle(h, () => this._ai.finopsListLimits(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/finops/limits/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.finopsGetLimit(req.params.id, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/finops/limits/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.finopsSaveLimit(req.params.id, req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/finops/limits/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.finopsDeleteLimit(req.params.id, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/finops/limits/{id}/status`,
      handler: async (req, h) => this._handle(h, () => this._ai.finopsLimitStatus(req.params.id, req.query?.scopeId, this._metadata(req)))
    });

    // ── Usage records (persistence.usecases.usage) ──────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/usage/records`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageList(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/usage/summary`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageSummary(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/usage/sessions`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageSessions(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/usage/sessions/{sessionId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageSessionCost(req.params.sessionId, this._metadata(req), { provider: req.query?.provider === 'true' }))
    });
    this._server.route({
      method: 'GET', path: `${p}/usage/export`,
      handler: async (req, h) => {
        try {
          const { contentType, body } = await this._ai.usageExport(this._clean(req.query), this._metadata(req));
          const ext = contentType.startsWith('text/csv') ? 'csv' : 'json';
          return h.response(body).type(contentType).header('Content-Disposition', `attachment; filename="usage.${ext}"`);
        } catch (err) {
          return this._handle(h, () => { throw err; });
        }
      }
    });
    this._server.route({
      method: 'GET', path: `${p}/me/usage`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageMySummary(this._clean(req.query), this._metadata(req)))
    });
    // Conversation memory (memory extension / X-Session-Id): the caller's own conversations.
    this._server.route({
      method: 'GET', path: `${p}/me/conversations`,
      handler: async (req, h) => this._handle(h, () => this._ai.memoryMySessions(this._clean(req.query), this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/me/conversations/{sessionId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.memoryDeleteMySession(req.params.sessionId, this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/usage/records/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.usageGet(req.params.id, this._metadata(req)))
    });

    // ── OpenAI-compatible LLM endpoint ─────────────────────────────────────
    // Lets any OpenAI client use the gateway by changing only its base URL to
    // {gateway}{prefix}/v1 and its API key to a gateway key: same request/
    // response/SSE format as OpenAI's Chat Completions API, same protection as
    // POST /llm/call (Secure Data, per-user/Tenant provider key, circuit
    // breaker, rate limit) — it goes through llmCall()/llmStream(). The LLM is
    // resolved from `model` (AiGateway.llmResolveModel), never from the path;
    // owned_by is the LLM (adapter) id. {model*}: a model id may contain '/'.
    this._server.route({
      method: 'POST', path: `${p}/v1/chat/completions`,
      handler: async (req, h) => this._openAiChatCompletions(req, h)
    });
    // POST /v1/embeddings — OpenAI Embeddings API, same protection as chat completions.
    this._server.route({
      method: 'POST', path: `${p}/v1/embeddings`,
      handler: async (req, h) => this._openAi(h, async () => {
        const metadata = this._metadata(req);
        const mapped = OpenAiEmbeddings.toEmbedRequest(req.payload);
        const target = await this._ai.llmResolveModel(mapped.model, metadata);
        if (target.type !== 'embedding') throw wrongModelType(mapped.model, `${article(target.type)} ${target.type} model, not an embedding model`);
        mapped.request.llm = { id: target.adapterId, model: target.providerModel };
        const result = await this._ai.llmEmbed(mapped.request, metadata);
        return OpenAiEmbeddings.toResponse(result, mapped.model, mapped.encodingFormat);
      })
    });
    // ── Batch API, OpenAI-compatible: files (JSONL) and batches; each line runs as the creator.
    const batchMaxBytes = (this._ai.batch?.maxFileBytes ?? 50 * 1024 * 1024) + 1024 * 1024;
    this._server.route({
      method: 'POST', path: `${p}/v1/files`,
      options: { payload: { output: 'data', parse: true, multipart: { output: 'annotated' }, maxBytes: batchMaxBytes } },
      handler: async (req, h) => this._openAi(h, () => {
        const payload = req.payload ?? {};
        const file = payload.file;
        const content = Buffer.isBuffer(file?.payload) ? file.payload : (typeof file === 'string' ? file : null);
        return this._ai.batchFileUpload({ purpose: payload.purpose, filename: file?.filename, content }, this._metadata(req));
      }),
    });
    this._server.route({ method: 'GET', path: `${p}/v1/files`, handler: async (req, h) => this._openAi(h, () => this._ai.batchFileList(this._clean(req.query), this._metadata(req))) });
    this._server.route({ method: 'GET', path: `${p}/v1/files/{fileId}`, handler: async (req, h) => this._openAi(h, () => this._ai.batchFileGet(req.params.fileId, this._metadata(req))) });
    this._server.route({ method: 'DELETE', path: `${p}/v1/files/{fileId}`, handler: async (req, h) => this._openAi(h, () => this._ai.batchFileDelete(req.params.fileId, this._metadata(req))) });
    this._server.route({
      method: 'GET', path: `${p}/v1/files/{fileId}/content`,
      handler: async (req, h) => this._openAi(h, async () =>
        h.response(await this._ai.batchFileContent(req.params.fileId, this._metadata(req))).type('application/jsonl').takeover()),
    });
    this._server.route({ method: 'POST', path: `${p}/v1/batches`, handler: async (req, h) => this._openAi(h, () => this._ai.batchCreate(req.payload ?? {}, this._metadata(req))) });
    this._server.route({ method: 'GET', path: `${p}/v1/batches`, handler: async (req, h) => this._openAi(h, () => this._ai.batchList(this._clean(req.query), this._metadata(req))) });
    this._server.route({ method: 'GET', path: `${p}/v1/batches/{batchId}`, handler: async (req, h) => this._openAi(h, () => this._ai.batchGet(req.params.batchId, this._metadata(req))) });
    this._server.route({ method: 'POST', path: `${p}/v1/batches/{batchId}/cancel`, handler: async (req, h) => this._openAi(h, () => this._ai.batchCancel(req.params.batchId, this._metadata(req))) });
    // ── OAuth 2.1 protected-resource metadata (RFC 9728, MCP authorization) — public.
    this._server.route({
      method: 'GET', path: '/.well-known/oauth-protected-resource',
      handler: async (req, h) => (this._ai.oauthResourceMetadata
        ? h.response(this._ai.oauthResourceMetadata).code(200)
        : h.response({ error: 'not configured (security.oauth)' }).code(404))
    });

    // ── Health — public: liveness never checks dependencies; readiness does.
    this._server.route({
      method: 'GET', path: `${p}/health/live`,
      handler: async (req, h) => h.response(this._ai.health?.live() ?? { status: 'ok' }).code(200)
    });
    this._server.route({
      method: 'GET', path: `${p}/health/ready`,
      handler: async (req, h) => {
        const r = this._ai.health ? await this._ai.health.ready() : { status: 'ok', httpStatus: 200, checks: [] };
        const { httpStatus, ...body } = r;
        return h.response(body).code(httpStatus);
      }
    });

    // POST /v1/audio/transcriptions — OpenAI Audio API (multipart), through llmCall(): Secure Data
    // on the prompt and output rules on the transcript, key, retries, quotas, cost per minute.
    this._server.route({
      method: 'POST', path: `${p}/v1/audio/transcriptions`,
      options: { payload: { output: 'data', parse: true, multipart: { output: 'annotated' }, maxBytes: OpenAiAudio.MAX_BYTES + 1024 * 1024 } },
      handler: async (req, h) => this._legacyCall(req) ? this._legacyTranscription(req, h) : this._openAi(h, async () => {
        const metadata = this._metadata(req);
        const mapped = OpenAiAudio.toTranscriptionRequest(req.payload);
        const target = await this._ai.llmResolveModel(mapped.model, metadata);
        if (target.type !== 'audio') throw wrongModelType(mapped.model, `${article(target.type)} ${target.type} model, not a speech-to-text (type: audio) model`);
        mapped.request.llm = { id: target.adapterId, model: target.providerModel };
        const response = await this._ai.llmCall(mapped.request, metadata, { route: 'openai.audio.transcriptions' });
        const body = OpenAiAudio.toResponse(response, mapped.responseFormat);
        return typeof body === 'string' ? h.response(body).type('text/plain; charset=utf-8').takeover() : body;
      })
    });
    // Beesion legacy contract (compatibility.beesionLegacy, DEPRECATED): ai-gateway's former paths.
    this._server.route({ method: 'POST', path: `${p}/completions`, handler: (req, h) => this._legacyCompletion(req, h) });
    this._server.route({
      method: 'POST', path: `${p}/audio/transcription`,
      options: { payload: { output: 'data', parse: true, multipart: { output: 'annotated' }, maxBytes: OpenAiAudio.MAX_BYTES + 1024 * 1024 } },
      handler: (req, h) => this._legacyTranscription(req, h),
    });
    this._server.route({ method: 'POST', path: `${p}/text/speech`, handler: (req, h) => this._legacySpeech(req, h) });
    // POST /v1/audio/speech — OpenAI text-to-speech, same pipeline (Secure Data and guardrails on the
    // text, key, retries, quotas, cost per character); the reply is the audio itself.
    this._server.route({
      method: 'POST', path: `${p}/v1/audio/speech`,
      handler: async (req, h) => this._legacyCall(req) ? this._legacySpeech(req, h) : this._openAi(h, async () => {
        const metadata = this._metadata(req);
        const mapped = OpenAiSpeech.toSpeechRequest(req.payload);
        const target = await this._ai.llmResolveModel(mapped.model, metadata);
        if (target.type !== 'speech') throw wrongModelType(mapped.model, `${article(target.type)} ${target.type} model, not a text-to-speech (type: speech) model`);
        mapped.request.llm = { id: target.adapterId, model: target.providerModel };
        const result = await this._ai.llmSpeak(mapped.request, metadata);
        return h.response(result.buffer).type(result.contentType).header('X-Gateway-Model', String(target.providerModel)).header('X-Gateway-Provider', String(target.adapterId)).takeover();
      })
    });
    // POST /v1/images/generations — OpenAI Images API, same pipeline (Secure Data on the prompt).
    this._server.route({
      method: 'POST', path: `${p}/v1/images/generations`,
      handler: async (req, h) => this._openAi(h, async () => {
        const metadata = this._metadata(req);
        const mapped = OpenAiImages.toImageRequest(req.payload);
        const target = await this._ai.llmResolveModel(mapped.model, metadata);
        if (target.type !== 'image') throw wrongModelType(mapped.model, `${article(target.type)} ${target.type} model, not an image (type: image) model`);
        mapped.request.llm = { id: target.adapterId, model: target.providerModel };
        return OpenAiImages.toResponse(await this._ai.llmGenerateImage(mapped.request, metadata));
      })
    });
    // POST /v1/responses — OpenAI Responses API (stateless: no store, no previous_response_id).
    this._server.route({
      method: 'POST', path: `${p}/v1/responses`,
      handler: async (req, h) => this._openAiResponses(req, h)
    });
    // POST /v1/messages — Anthropic Messages API (any Anthropic SDK/client with its
    // base URL set to {gateway}{prefix}), same pipeline as chat completions; any LLM.
    this._server.route({
      method: 'POST', path: `${p}/v1/messages`,
      handler: async (req, h) => this._anthropicMessages(req, h)
    });
    this._server.route({
      method: 'POST', path: `${p}/v1/messages/count_tokens`,
      handler: async (req, h) => this._anthropic(h, async () => {
        const { model, inputTokens } = Anthropic.countTokens(req.payload);
        await this._resolveChatModel(model, this._metadata(req));
        return { input_tokens: inputTokens };
      })
    });
    this._server.route({
      method: 'GET', path: `${p}/v1/models`,
      handler: async (req, h) => this._openAi(h, async () => ({
        object: 'list',
        data: (await this._ai.llmListAllModels(this._metadata(req))).map(m => OpenAi.model(m.id, m.adapterId)),
      }))
    });
    this._server.route({
      method: 'GET', path: `${p}/v1/models/{model*}`,
      handler: async (req, h) => this._openAi(h, async () => {
        const target = await this._ai.llmResolveModel(req.params.model, this._metadata(req));
        return OpenAi.model(target.id, target.adapterId);
      })
    });

    // ── Secure Data policy ───────────────────────────────────────────────────
    // Runtime-editable PII/secrets protection policy.
    // PUT validates before saving (400 keeps the current policy); PUT/DELETE
    // honour security.dataProtectionAdminRoles (403) when configured.
    this._server.route({
      method: 'GET', path: `${p}/security/data-protection`,
      handler: async (req, h) => this._handle(h, () => this._ai.secureDataGetPolicy(this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/security/data-protection`,
      handler: async (req, h) => this._handle(h, () => this._ai.secureDataSetPolicy(req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/security/data-protection/preview`,
      handler: async (req, h) => this._handle(h, () => this._ai.secureDataPreview(req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'POST', path: `${p}/security/data-protection/self-test`,
      handler: async (req, h) => this._handle(h, () => this._ai.secureDataRunSelfTests(req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/security/data-protection`,
      handler: async (req, h) => this._handle(h, () => this._ai.secureDataResetPolicy(this._metadata(req)))
    });

    // ── Secure Data configurations, versions and test cases ──
    const sd = `${p}/security/data-protection/configurations`;
    const route = (method, path, fn, status) => this._server.route({
      method, path, handler: async (req, h) => this._handle(h, () => fn(req, this._metadata(req)), status)
    });
    route('GET',    sd, (req, md) => this._ai.secureDataListConfigurations(md));
    route('POST',   sd, (req, md) => this._ai.secureDataCreateConfiguration(req.payload || {}, md), 201);
    route('GET',    `${sd}/{name}`, (req, md) => this._ai.secureDataGetConfiguration(req.params.name, md));
    route('PUT',    `${sd}/{name}`, (req, md) => this._ai.secureDataUpdateConfiguration(req.params.name, req.payload || {}, md));
    route('DELETE', `${sd}/{name}`, (req, md) => this._ai.secureDataRemoveConfiguration(req.params.name, md));
    route('GET',    `${sd}/{name}/draft`, (req, md) => this._ai.secureDataGetDraft(req.params.name, md));
    route('PUT',    `${sd}/{name}/draft`, (req, md) => this._ai.secureDataSaveDraft(req.params.name, req.payload || {}, md));
    route('DELETE', `${sd}/{name}/draft`, (req, md) => this._ai.secureDataRemoveDraft(req.params.name, md));
    route('GET',    `${sd}/{name}/versions`, (req, md) => this._ai.secureDataListVersions(req.params.name, this._clean({ range: req.query?.range }), md));
    route('POST',   `${sd}/{name}/versions`, (req, md) => this._ai.secureDataPublishVersion(req.params.name, req.payload || {}, md), 201);
    route('GET',    `${sd}/{name}/versions/{version}`, (req, md) => this._ai.secureDataGetVersion(req.params.name, req.params.version, md));
    route('POST',   `${sd}/{name}/versions/{version}/retire`, (req, md) => this._ai.secureDataRetireVersion(req.params.name, req.params.version, md));
    route('POST',   `${sd}/{name}/versions/{version}/self-test`, (req, md) =>
      this._ai.secureDataRunSelfTests({ configuration: req.params.name, version: req.params.version }, md));
    route('GET',    `${sd}/{name}/tests`, (req, md) => this._ai.secureDataListTests(req.params.name, this._clean({ version: req.query?.version }), md));
    route('POST',   `${sd}/{name}/tests`, (req, md) => this._ai.secureDataCreateTest(req.params.name, req.payload || {}, md), 201);
    route('PUT',    `${sd}/{name}/tests/{testId}`, (req, md) => this._ai.secureDataUpdateTest(req.params.name, req.params.testId, req.payload || {}, md));
    route('DELETE', `${sd}/{name}/tests/{testId}`, (req, md) => this._ai.secureDataRemoveTest(req.params.name, req.params.testId, md));

    // ── MCP tool transformations ──────────
    // Configurations with immutable versions; a Tenant may be assigned one (none: no
    // transformation). Writes honour security.toolTransformationAdminRoles (403).
    const tt = `${p}/mcp/tool-transformations`;
    route('GET',    `${tt}/configurations`, (req, md) => this._ai.toolTransformationListConfigurations(md));
    route('POST',   `${tt}/configurations`, (req, md) => this._ai.toolTransformationCreateConfiguration(req.payload || {}, md), 201);
    route('GET',    `${tt}/configurations/{name}`, (req, md) => this._ai.toolTransformationGetConfiguration(req.params.name, md));
    route('PUT',    `${tt}/configurations/{name}`, (req, md) => this._ai.toolTransformationUpdateConfiguration(req.params.name, req.payload || {}, md));
    route('DELETE', `${tt}/configurations/{name}`, (req, md) => this._ai.toolTransformationRemoveConfiguration(req.params.name, md));
    route('GET',    `${tt}/configurations/{name}/draft`, (req, md) => this._ai.toolTransformationGetDraft(req.params.name, md));
    route('PUT',    `${tt}/configurations/{name}/draft`, (req, md) => this._ai.toolTransformationSaveDraft(req.params.name, req.payload || {}, md));
    route('DELETE', `${tt}/configurations/{name}/draft`, (req, md) => this._ai.toolTransformationRemoveDraft(req.params.name, md));
    route('GET',    `${tt}/configurations/{name}/versions`, (req, md) => this._ai.toolTransformationListVersions(req.params.name, this._clean({ range: req.query?.range }), md));
    route('POST',   `${tt}/configurations/{name}/versions`, (req, md) => this._ai.toolTransformationPublishVersion(req.params.name, req.payload || {}, md), 201);
    route('GET',    `${tt}/configurations/{name}/versions/{version}`, (req, md) => this._ai.toolTransformationGetVersion(req.params.name, req.params.version, md));
    route('POST',   `${tt}/configurations/{name}/versions/{version}/retire`, (req, md) => this._ai.toolTransformationRetireVersion(req.params.name, req.params.version, md));
    route('POST',   `${tt}/configurations/{name}/versions/{version}/self-test`, (req, md) => this._ai.toolTransformationRunSelfTests(req.params.name, req.params.version, md));
    route('GET',    `${tt}/configurations/{name}/tests`, (req, md) => this._ai.toolTransformationListTests(req.params.name, this._clean({ version: req.query?.version }), md));
    route('POST',   `${tt}/configurations/{name}/tests`, (req, md) => this._ai.toolTransformationCreateTest(req.params.name, req.payload || {}, md), 201);
    route('PUT',    `${tt}/configurations/{name}/tests/{testId}`, (req, md) => this._ai.toolTransformationUpdateTest(req.params.name, req.params.testId, req.payload || {}, md));
    route('DELETE', `${tt}/configurations/{name}/tests/{testId}`, (req, md) => this._ai.toolTransformationRemoveTest(req.params.name, req.params.testId, md));
    route('POST',   `${tt}/self-test`, (req, md) => this._ai.toolTransformationRunSelfTestsOfContent(req.payload || {}, md));
    route('POST',   `${tt}/preview`, (req, md) => this._ai.toolTransformationPreview(req.payload || {}, md));
    route('GET',    `${p}/tenants/{tenantId}/tool-transformation`, (req, md) => this._ai.tenantGetToolTransformation(req.params.tenantId, md));
    route('PUT',    `${p}/tenants/{tenantId}/tool-transformation`, (req, md) => this._ai.tenantSetToolTransformation(req.params.tenantId, req.payload || {}, md));
    route('DELETE', `${p}/tenants/{tenantId}/tool-transformation`, (req, md) => this._ai.tenantClearToolTransformation(req.params.tenantId, md));

    // Secure Data configuration version a Tenant's calls use (none: the default).
    // Guardrails: configured policies, and a Tenant's policy.
    route('GET',    `${p}/security/guardrails`, (req, md) => this._ai.guardrailsDescribe(md));
    // Runtime config: routing.models | rateLimits | cache | guardrails.
    route('GET',    `${p}/admin/capabilities`, (req, md) => this._ai.adminCapabilities(md));
    route('GET',    `${p}/admin/resilience`, (req, md) => this._ai.adminResilience(md));
    // Feedback.
    route('POST',   `${p}/v1/feedback`, (req, md) => this._ai.feedbackSubmit(req.payload ?? {}, md), 201);
    route('GET',    `${p}/feedback`, (req, md) => this._ai.feedbackList(this._clean(req.query), md));
    route('GET',    `${p}/feedback/summary`, (req, md) => this._ai.feedbackSummary(this._clean(req.query), md));
    // Prompt management.
    route('GET',    `${p}/prompts`, (req, md) => this._ai.promptsList(md));
    route('GET',    `${p}/prompts/{name}`, (req, md) => this._ai.promptsGet(req.params.name, md));
    route('POST',   `${p}/prompts/{name}/versions`, (req, md) => this._ai.promptsCreateVersion(req.params.name, req.payload ?? {}, md), 201);
    route('GET',    `${p}/prompts/{name}/versions/{version}`, (req, md) => this._ai.promptsGetVersion(req.params.name, req.params.version, md));
    route('PUT',    `${p}/prompts/{name}/labels/{label}`, (req, md) => this._ai.promptsSetLabel(req.params.name, req.params.label, req.payload?.version, md));
    route('DELETE', `${p}/prompts/{name}/labels/{label}`, (req, md) => this._ai.promptsRemoveLabel(req.params.name, req.params.label, md));
    route('POST',   `${p}/prompts/{name}/render`, (req, md) => this._ai.promptsRender({ ...(req.payload ?? {}), name: req.params.name }, md));
    // MCP registry.
    route('POST',   `${p}/mcp/connections/{name}/approve`, (req, md) => this._ai.mcpApproveConnection(req.params.name, md));
    route('POST',   `${p}/mcp/connections/{name}/reject`, (req, md) => this._ai.mcpRejectConnection(req.params.name, md));
    route('GET',    `${p}/mcp/tools/{toolName}/history`, (req, md) => this._ai.mcpToolHistory(req.params.toolName, md));
    // Audit trail and right to erasure.
    route('GET',    `${p}/audit/events`, (req, md) => this._ai.auditList(this._clean(req.query), md));
    route('GET',    `${p}/audit/events/{id}`, (req, md) => this._ai.auditGet(req.params.id, md));
    route('GET',    `${p}/privacy/erasures`, (req, md) => this._ai.privacyErasures(this._clean(req.query), md));
    route('DELETE', `${p}/privacy/users/{username}`, (req, md) => this._ai.privacyEraseUser(req.params.username, md));
    route('GET',    `${p}/admin/config`, (req, md) => this._ai.runtimeConfigList(md));
    route('GET',    `${p}/admin/config/{section}`, (req, md) => this._ai.runtimeConfigGet(req.params.section, md));
    route('PUT',    `${p}/admin/config/{section}`, (req, md) => this._ai.runtimeConfigSet(req.params.section, req.payload ?? {}, md, this._expectedVersion(req)));
    route('DELETE', `${p}/admin/config/{section}`, (req, md) => this._ai.runtimeConfigDelete(req.params.section, md, this._expectedVersion(req)));
    route('GET',    `${p}/admin/config/{section}/history`, (req, md) => this._ai.runtimeConfigHistory(req.params.section, md));
    route('POST',   `${p}/admin/config/{section}/rollback`, (req, md) => this._ai.runtimeConfigRollback(req.params.section, req.payload?.version, md, this._expectedVersion(req)));
    // IP allow-list of a Tenant's users.
    route('PUT',    `${p}/tenants/{tenantId}/network`, (req, md) => this._ai.tenantSetNetwork(req.params.tenantId, req.payload || {}, md));
    route('DELETE', `${p}/tenants/{tenantId}/network`, (req, md) => this._ai.tenantClearNetwork(req.params.tenantId, md));
    route('PUT',    `${p}/tenants/{tenantId}/guardrails`, (req, md) => this._ai.tenantSetGuardrails(req.params.tenantId, req.payload?.policy, md));
    route('DELETE', `${p}/tenants/{tenantId}/guardrails`, (req, md) => this._ai.tenantClearGuardrails(req.params.tenantId, md));
    route('GET',    `${p}/tenants/{tenantId}/data-protection`, (req, md) => this._ai.tenantGetDataProtection(req.params.tenantId, md));
    route('PUT',    `${p}/tenants/{tenantId}/data-protection`, (req, md) => this._ai.tenantSetDataProtection(req.params.tenantId, req.payload || {}, md));
    route('DELETE', `${p}/tenants/{tenantId}/data-protection`, (req, md) => this._ai.tenantClearDataProtection(req.params.tenantId, md));

    // GET /llm/providers — list all registered LLM providers (adapters) with
    // their descriptor cards.
    this._server.route({
      method: 'GET', path: `${p}/llm/providers`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmListProviders(this._metadata(req)))
    });

    // GET /llm/providers/{id} — single provider card.
    this._server.route({
      method: 'GET', path: `${p}/llm/providers/{id}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmGetCard(req.params.id, this._metadata(req)))
    });

    // GET /llm/providers/{id}/models — models associated with a single provider:
    // its card's (source: card) and the ones added at runtime (source: repository).
    this._server.route({
      method: 'GET', path: `${p}/llm/providers/{id}/models`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmListModels(req.params.id, this._metadata(req)))
    });

    // PUT/DELETE /llm/providers/{id}/models/{model} — models added at runtime, shared
    // by every replica (persistence.usecases.llmModel). A model id belongs to a single
    // LLM (409, suggesting "{id}/{model}"); card models are changed in the card (409).
    // Restricted to security.llmModelAdminRoles (403), when set.
    // ── Model prices (FinOps) — card prices + persistence.usecases.llmPrice ──
    // Registered before the {model*} catch-all routes; a model id never ends in "/price".
    this._server.route({
      method: 'GET', path: `${p}/llm/prices`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmListPrices(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/llm/providers/{id}/prices/{model*}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmGetPrice(req.params.id, req.params.model, this._metadata(req)))
    });
    this._server.route({
      method: 'PUT', path: `${p}/llm/providers/{id}/prices/{model*}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmSetPrice(req.params.id, req.params.model, req.payload || {}, this._metadata(req)), 201)
    });
    this._server.route({
      method: 'DELETE', path: `${p}/llm/providers/{id}/prices/{model*}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmRetirePrice(req.params.id, req.params.model, req.query?.effectiveFrom, this._metadata(req)))
    });

    this._server.route({
      method: 'PUT', path: `${p}/llm/providers/{id}/models/{model*}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmSaveModel(req.params.id, req.params.model, req.payload || {}, this._metadata(req)))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/llm/providers/{id}/models/{model*}`,
      handler: async (req, h) => this._handle(h, () => this._ai.llmDeleteModel(req.params.id, req.params.model, this._metadata(req)))
    });

    // ── Sessions — active GatewayClient connections ────────────────────────────
    this._server.route({
      method: 'GET', path: `${p}/me`,
      handler: async (req, h) => this._handle(h, () => Promise.resolve(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/me/apikey`,
      handler: async (req, h) => this._handle(h, () => this._ai.accountMyApiKey(this._metadata(req)))
    });
    this._server.route({
      method: 'GET', path: `${p}/sessions`,
      handler: async (req, h) => this._handle(h, () => this._ai.listSessions(this._clean(req.query)))
    });
    this._server.route({
      method: 'GET', path: `${p}/sessions/{sessionId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.getSession(req.params.sessionId))
    });
    this._server.route({
      method: 'DELETE', path: `${p}/sessions/{sessionId}`,
      handler: async (req, h) => this._handle(h, () => this._ai.deleteSession(req.params.sessionId))
    });
    this._server.route({
      method: 'POST', path: `${p}/sessions/clean-orphans`,
      handler: async (req, h) => this._handle(h, () => this._ai.cleanOrphanSessions())
    });

    // ── Swagger docs ──────────────────────────────────────────────────────────
    this._registerSwagger();
  }

  // ─── Swagger ────────────────────────────────────────────────────────────────

  /**
   * Registers GET /swagger (UI) and GET /swagger.json (spec).
   * Both routes bypass authentication so the docs are always reachable.
   * Set swaggerEnabled=false in the constructor to skip them entirely.
   */
  _registerSwagger() {
    if (!this._swaggerEnabled) return;

    const specPath = this._swaggerSpecPath;

    // ── GET /swagger.json ────────────────────────────────────────────────────
    this._server.route({
      method: 'GET',
      path: '/swagger.json',
      handler: (req, h) => {
        try {
          const spec = SafeServer.spec(specPath);
          return h.response(spec).type('application/json');
        } catch (err) {
          return h.response({ error: `Cannot load spec: ${err.message}` }).code(500);
        }
      }
    });

    // ── GET /swagger ─────────────────────────────────────────────────────────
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
  <title>AiGateway — API Docs</title>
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

  // ─── Internal ──────────────────────────────────────────────────────────────

  async _handle(h, fn, successCode = 200) {
    try {
      const result = await fn();
      return h.response(result ?? { ok: true }).code(successCode);
    } catch (err) {
      // Errors that carry their own HTTP status (e.g. SecurityPolicyViolationError,
      // SecureDataFilterUnavailableError) take precedence over the substring mapping below.
      if (Number.isInteger(err.httpStatus)) {
        const body = typeof err.toResponseBody === 'function'
          ? err.toResponseBody()
          : { error: err.message, code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
        const response = h.response(body).code(err.httpStatus);
        // e.g. UpstreamError's WWW-Authenticate on a 401, so an OAuth2 client
        // knows its (propagated) token must be refreshed.
        for (const [k, v] of Object.entries(err.headers || {})) response.header(k, v);
        return response;
      }
      // Legacy mapping for errors without httpStatus (new code throws GatewayError instead).
      const code = err.message?.includes('not found') ? 404
        : err.message?.includes('not registered') ? 404
          : err.message?.includes('already in state') ? 409
            : err.message?.includes('already exists') ? 409
              : err.message?.includes('Loop Limit Exceeded') ? 429
                : err.message?.includes('Rate Limit Exceeded') ? 429
                  : err.message?.includes('Provider Unavailable') ? 503
                    : 500;
      const codeName = { 404: 'NOT_FOUND', 409: 'CONFLICT', 429: 'RATE_LIMITED', 503: 'UNAVAILABLE', 500: 'INTERNAL_ERROR' }[code];
      if (code === 500) log.error(`unhandled error: ${err.message}`, { err });
      return h.response({ error: err.message, code: err.code ?? codeName, message: err.message }).code(code);
    }
  }

  /** Runs fn and answers in OpenAI's format: the result as-is, or { error: { message, type, param, code } }. */
  async _openAi(h, fn) {
    try {
      const result = await fn();
      if (result && typeof result.takeover === 'function' && typeof result.code === 'function') return result.code(200);
      return h.response(result).code(200);
    } catch (err) {
      const { status, body, headers } = OpenAi.error(err);
      const response = h.response(body).code(status);
      for (const [k, v] of Object.entries(headers)) response.header(k, v);
      return response;
    }
  }

  /** A model for chat-style routes: unknown or outside the caller's domains → 404, an embedding model → 404 too. */
  async _resolveChatModel(model, metadata) {
    const target = await this._ai.llmResolveModel(model, metadata);
    const elsewhere = { embedding: 'POST /v1/embeddings', audio: 'POST /v1/audio/transcriptions', speech: 'POST /v1/audio/speech', image: 'POST /v1/images/generations' };
    if (target.type && target.type !== 'chat') throw wrongModelType(model, `${article(target.type)} ${target.type} model: use ${elsewhere[target.type] ?? 'its own endpoint'}`);
    return target;
  }

  /** Runs fn and answers in Anthropic's format: the result as-is, or { type: 'error', error: { type, message } }. */
  async _anthropic(h, fn) {
    try {
      return h.response(await fn()).code(200);
    } catch (err) {
      return this._anthropicError(h, err);
    }
  }

  _anthropicError(h, err) {
    const { status, body, headers } = Anthropic.error(err);
    const response = h.response(body).code(status);
    for (const [k, v] of Object.entries(headers)) response.header(k, v);
    return response;
  }

  async _openAiResponses(req, h) {
    const metadata = this._metadata(req);
    const cache = this._cacheControl(req);
    const served = {};
    let mapped;
    let events;
    try {
      mapped = OpenAiResponses.toLlmRequest(req.payload);
      const target = await this._resolveChatModel(mapped.model, metadata);
      mapped.request.llm = { ...mapped.request.llm, id: target.adapterId, model: target.providerModel };
      mapped.request = this._withMemory(req, mapped.request);
      if (!mapped.stream) {
        const response = await this._ai.llmCall(mapped.request, metadata, { route: 'openai.responses', cache, served });
        const ctx = OpenAiResponses.context(mapped.model, mapped.echo);
        const body = OpenAiResponses.response(ctx, { output: OpenAiResponses.output(response, ctx), usage: response.usage ?? {}, stopReason: response.stopReason });
        return this._withGatewayHeaders(h.response(body).code(200), cache, served);
      }
      events = await this._ai.llmStream(mapped.request, metadata, { route: 'openai.responses', cache, served });
    } catch (err) {
      const { status, body, headers } = OpenAi.error(err);
      const response = h.response(body).code(status);
      for (const [k, v] of Object.entries(headers)) response.header(k, v);
      return response;
    }

    const out = new PassThrough();
    const send = (event, data) => out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const writer = OpenAiResponses.streamWriter(OpenAiResponses.context(mapped.model, mapped.echo), send);
    let aborted = false;
    req.raw.res.once('close', () => { aborted = true; events.return?.().catch(() => {}); });

    (async () => {
      try {
        writer.start();
        for await (const event of events) {
          if (aborted) break;
          if (event.type === 'text') writer.text(event.text);
          else if (event.type === 'tool_call_delta') writer.toolCallDelta(event);
          else if (event.type === 'done') writer.done(event.response);
        }
      } catch (err) {
        if (!aborted) writer.error(OpenAi.error(err).body);
      } finally {
        out.end();
      }
    })();

    return this._withGatewayHeaders(h.response(out)
      .type('text/event-stream')
      .header('Cache-Control', 'no-cache')
      .header('X-Accel-Buffering', 'no')
      .compressed('identity'), cache, served);
  }

  async _anthropicMessages(req, h) {
    const metadata = this._metadata(req);
    const cache = this._cacheControl(req);
    const served = {};
    let mapped;
    let events;
    try {
      mapped = Anthropic.toLlmRequest(req.payload);
      const target = await this._resolveChatModel(mapped.model, metadata);
      mapped.request.llm = { ...mapped.request.llm, id: target.adapterId, model: target.providerModel };
      mapped.request = this._withMemory(req, mapped.request);
      if (!mapped.stream) {
        const response = await this._ai.llmCall(mapped.request, metadata, { route: 'anthropic.messages', cache, served });
        return this._withGatewayHeaders(h.response(Anthropic.message(response, Anthropic.context(mapped.model))).code(200), cache, served);
      }
      // Rejections (BLOCK, quotas, missing key…) throw here, as a plain HTTP error.
      events = await this._ai.llmStream(mapped.request, metadata, { route: 'anthropic.messages', cache, served });
    } catch (err) {
      return this._anthropicError(h, err);
    }

    const out = new PassThrough();
    const send = (event, data) => out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const writer = Anthropic.streamWriter(Anthropic.context(mapped.model), send);
    let aborted = false;
    req.raw.res.once('close', () => { aborted = true; events.return?.().catch(() => {}); });

    (async () => {
      try {
        writer.start();
        for await (const event of events) {
          if (aborted) break;
          if (event.type === 'text') writer.text(event.text);
          else if (event.type === 'tool_call_delta') writer.toolCallDelta(event);
          else if (event.type === 'done') writer.done(event.response);
        }
      } catch (err) {
        // Headers are already sent: Anthropic clients read an `error` event.
        if (!aborted) send('error', Anthropic.error(err).body);
      } finally {
        out.end();
      }
    })();

    return this._withGatewayHeaders(h.response(out)
      .type('text/event-stream')
      .header('Cache-Control', 'no-cache')
      .header('X-Accel-Buffering', 'no')
      .compressed('identity'), cache, served);
  }

  async _openAiChatCompletions(req, h) {
    if (this._legacyCall(req)) return this._legacyCompletion(req, h);
    const metadata = this._metadata(req);
    const cache = this._cacheControl(req);
    const served = {};
    let mapped;
    let events;
    try {
      mapped = OpenAi.toLlmRequest(req.payload);
      // Unknown model, or of an LLM outside the caller's domains → 404 model_not_found, before any key lookup.
      const target = await this._resolveChatModel(mapped.model, metadata);
      mapped.request.llm = { ...mapped.request.llm, id: target.adapterId, model: target.providerModel };
      mapped.request = this._withMemory(req, mapped.request);
      if (!mapped.stream) {
        // ?debug=true (gateway extension, non-streamed only): same Secure Data debug view as
        // POST /llm/call?debug=true, plus the gateway's own usage/stop reason, under `gateway`.
        const debug = req.query?.debug === 'true';
        const response = await this._ai.llmCall(mapped.request, metadata, { debug, cache, served });
        const completion = OpenAi.completion(response, OpenAi.context(mapped.model));
        if (debug) completion.gateway = OpenAi.debug(response);
        return this._withGatewayHeaders(h.response(completion).code(200), cache, served);
      }
      // Rejections (BLOCK, filter down, missing key, rate limit…) throw here, as a plain HTTP error.
      events = await this._ai.llmStream(mapped.request, metadata, { cache, served });
    } catch (err) {
      const { status, body, headers } = OpenAi.error(err);
      const response = h.response(body).code(status);
      for (const [k, v] of Object.entries(headers)) response.header(k, v);
      return response;
    }

    const ctx = OpenAi.context(mapped.model);
    const out = new PassThrough();
    const send = (data) => out.write(`data: ${JSON.stringify(data)}\n\n`);
    let aborted = false;
    req.raw.res.once('close', () => { aborted = true; events.return?.().catch(() => {}); });

    (async () => {
      const streamedTools = new Set();
      try {
        send(OpenAi.chunk(ctx, { role: 'assistant', content: '' }));
        for await (const event of events) {
          if (aborted) break;
          if (event.type === 'text') { send(OpenAi.chunk(ctx, { content: event.text })); continue; }
          if (event.type === 'tool_call_delta') {
            streamedTools.add(event.index);
            send(OpenAi.chunk(ctx, { tool_calls: [OpenAi.toolCallDelta(event)] }));
            continue;
          }
          if (event.type !== 'done') continue;
          const response = event.response;
          // Tool calls not streamed as deltas (Secure Data on, buffered or cached reply…) go whole.
          const rest = OpenAi.toolCalls(response.toolCalls).filter(tc => !streamedTools.has(tc.index));
          if (rest.length) send(OpenAi.chunk(ctx, { tool_calls: rest }));
          send(OpenAi.chunk(ctx, {}, OpenAi.finishReason(response.stopReason)));
          if (mapped.includeUsage) send(OpenAi.chunk(ctx, null, null, OpenAi.usage(response.usage)));
        }
        if (!aborted) out.write('data: [DONE]\n\n');
      } catch (err) {
        // Headers are already sent: OpenAI clients read an `error` object in the stream.
        if (!aborted) send(OpenAi.error(err).body);
      } finally {
        out.end();
      }
    })();

    return this._withGatewayHeaders(h.response(out)
      .type('text/event-stream')
      .header('Cache-Control', 'no-cache')
      .header('X-Accel-Buffering', 'no')
      .compressed('identity'), cache, served);
  }

  /**
   * Conversation memory (gateway extension): body `memory: { sessionId, parentSessionId, topK, store }`
   * or the headers X-Session-Id / X-Parent-Session-Id / X-Memory-Top-K → request.memory, read by
   * ConversationMemoryStage (validated there; 404 MEMORY_NOT_CONFIGURED for a body `memory`
   * without the usecase). Without the usecase the headers become the `session` attribution tag
   * (usage record sessionId, cost per conversation) instead. Body `session` / `internal` → UsageTags.
   */
  _withMemory(req, request) {
    const payload = req.payload && typeof req.payload === 'object' ? req.payload : {};
    // Attribution tags (UsageTags): body `session` / `internal`, validated by the pipeline.
    const tags = {
      ...(payload.session !== undefined ? { session: payload.session } : {}),
      ...(payload.internal !== undefined ? { internal: payload.internal } : {}),
    };
    const body = payload.memory;
    const sessionId = req.headers['x-session-id'];
    if (body === undefined && !sessionId) return { ...request, ...tags };
    if (body === undefined && !this._ai.conversationMemory) {
      // No server-side memory here: the headers only attribute the call to a session (usage, cost).
      return {
        ...request,
        session: { sessionId: String(sessionId), ...(req.headers['x-parent-session-id'] ? { parentSessionId: String(req.headers['x-parent-session-id']) } : {}) },
        ...tags,
      };
    }
    const memory = body !== undefined ? body : {
      sessionId: String(sessionId),
      ...(req.headers['x-parent-session-id'] ? { parentSessionId: String(req.headers['x-parent-session-id']) } : {}),
      ...(req.headers['x-memory-top-k'] !== undefined ? { topK: Number(req.headers['x-memory-top-k']) } : {}),
    };
    return { ...request, memory, ...tags };
  }

  // ─── Beesion legacy contract (DEPRECATED — see legacy/BeesionLegacy.js) ────────

  /**
   * Optimistic concurrency of runtime config writes: the version the caller read, from the
   * `If-Match` header ("3" or W/"3") or `?expectedVersion=`. Absent → last write wins.
   */
  _expectedVersion(req) {
    const raw = req.headers['if-match'] ?? req.query?.expectedVersion;
    if (raw === undefined || raw === null || raw === '' || raw === '*') return {};
    const n = Number(String(raw).replace(/^W\//, '').replace(/"/g, '').trim());
    if (!Number.isInteger(n) || n < 0) throw Object.assign(new Error('If-Match / expectedVersion must be the section version (an integer)'), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
    return { expectedVersion: n };
  }

  /** compatibility.beesionLegacy, validated once per value (a runtime config change swaps it). null = disabled. */
  _legacyConfig() {
    const raw = this._ai.beesionLegacy ?? null;
    if (this._legacyCfg === undefined || this._legacyRaw !== raw) {
      this._legacyCfg = BeesionLegacy.normalize(raw);
      this._legacyRaw = raw;
    }
    return this._legacyCfg;
  }

  /** A /v1 call in the legacy contract: the query carries providerId (OpenAI clients never send it). */
  _legacyCall(req) {
    return req.query?.providerId !== undefined && Boolean(this._legacyConfig());
  }

  /** Model of the legacy request → a model of this gateway, of LLM `llmId` and type `type`. */
  async _legacyResolve(model, llmId, type, metadata) {
    for (const candidate of [model, `${llmId}/${model}`]) {
      const target = await this._ai.llmResolveModel(candidate, metadata).catch(() => null);
      if (target && target.adapterId === llmId && (target.type ?? 'chat') === type) return target;
      if (target && target.virtual && type === 'chat') return target;
    }
    throw new BeesionLegacy.LegacyError(400, 'AI_MODEL_NOT_FOUND', `model '${model}' of provider '${llmId}' (${type}) is not available`);
  }

  _legacyRespond(h, route, fn) {
    const cfg = this._legacyConfig();
    const deprecate = (response) => {
      response.header('Deprecation', 'true');
      if (cfg?.sunset) response.header('Sunset', cfg.sunset);
      return response;
    };
    if (!cfg) {
      return h.response({ code: 'LEGACY_API_DISABLED', message: 'the Beesion legacy API is not enabled (compatibility.beesionLegacy)' }).code(404);
    }
    if (!this._legacyWarned?.has(route)) {
      (this._legacyWarned ??= new Set()).add(route);
      log.warn(`deprecated Beesion legacy route in use: ${route} — migrate the client to the /v1 OpenAI-compatible API`);
    }
    try { this._ai.telemetry?.recordMetric?.('legacy.requests', 1, { route }); } catch { /* never breaks */ }
    return fn(cfg).then(r => deprecate(r)).catch((err) => {
      const { status, body, headers } = BeesionLegacy.error(err);
      const response = h.response(body).code(status);
      for (const [k, v] of Object.entries(headers)) response.header(k, v);
      return deprecate(response);
    });
  }

  _legacyCompletion(req, h) {
    return this._legacyRespond(h, 'legacy.completions', async (cfg) => {
      const metadata = this._metadata(req);
      const { provider, model, request } = BeesionLegacy.toCompletion(cfg, req.query?.providerId, req.payload);
      const target = await this._legacyResolve(model, provider.llm, 'chat', metadata);
      request.llm = { ...request.llm, id: target.adapterId, model: target.providerModel };
      const served = {};
      const response = await this._ai.llmCall(request, metadata, { route: 'beesion.completions', served });
      return this._withGatewayHeaders(h.response(BeesionLegacy.toResult(response, RequestContext.correlationId?.() ?? null)).code(200), null, served);
    });
  }

  _legacyTranscription(req, h) {
    return this._legacyRespond(h, 'legacy.audio.transcription', async (cfg) => {
      const metadata = this._metadata(req);
      const provider = BeesionLegacy.provider(cfg, req.query?.providerId);
      const model = (req.payload && typeof req.payload.model === 'string' && req.payload.model) || provider.stt;
      if (!model) throw new BeesionLegacy.LegacyError(400, 'VALIDATION_ERROR', `provider '${provider.id}' has no default speech-to-text model`);
      const target = await this._legacyResolve(model, provider.sttLlm, 'audio', metadata);
      const mapped = OpenAiAudio.toTranscriptionRequest({ model: target.id, file: req.payload?.file, ...(req.payload?.language ? { language: req.payload.language } : {}) });
      mapped.request.llm = { id: target.adapterId, model: target.providerModel };
      const response = await this._ai.llmCall(mapped.request, metadata, { route: 'openai.audio.transcriptions' });
      return h.response({ text: response.message ?? '' }).code(200);
    });
  }

  _legacySpeech(req, h) {
    return this._legacyRespond(h, 'legacy.text.speech', async (cfg) => {
      const metadata = this._metadata(req);
      const { provider, model, request } = BeesionLegacy.toSpeech(cfg, req.query?.providerId, req.payload);
      const target = await this._legacyResolve(model, provider.ttsLlm, 'speech', metadata);
      request.llm = { id: target.adapterId, model: target.providerModel };
      const result = await this._ai.llmSpeak(request, metadata);
      const ext = { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/aac': 'aac', 'audio/flac': 'flac' }[String(result.contentType).split(';')[0]] ?? 'bin';
      return h.response(result.buffer).type(result.contentType).header('Content-Disposition', `inline; filename="speech.${ext}"`).code(200);
    });
  }

  /** X-Gateway-Cache request header → { mode } (use | bypass | refresh; anything else = bypass). The pipeline fills `status`. */
  _cacheControl(req) {
    const asked = String(req.headers['x-gateway-cache'] ?? 'use').trim().toLowerCase();
    return { mode: ['use', 'bypass', 'refresh'].includes(asked) ? asked : 'bypass', status: null };
  }

  /**
   * X-Gateway-Cache: hit | miss | refresh | bypass — only when the response cache applied to the call.
   * X-Gateway-Model / X-Gateway-Provider: the model (and LLM) that actually answered — after a virtual
   * model's routing, a fallback or a `downgrade` limit it differs from the `model` asked for, which the
   * response body keeps.
   */
  _withGatewayHeaders(response, cache, served = null) {
    if (typeof response?.header !== 'function') return response;
    if (cache?.status) response.header('X-Gateway-Cache', cache.status);
    if (served?.model) response.header('X-Gateway-Model', String(served.model));
    if (served?.provider) response.header('X-Gateway-Provider', String(served.provider));
    return response;
  }

  _clean(query) {
    return Object.fromEntries(Object.entries(query || {}).filter(([, v]) => v !== undefined));
  }

  // ─── Auth A ────────────────────────────────────────────────────────────────

  _registerAuth() {
    this._server.ext('onPreHandler', async (request, h) => {
      // Swagger routes are always public
      if (request.path === '/swagger' || request.path === '/swagger.json') {
        return h.continue;
      }
      // Probes (kubelet, load balancers) carry no credentials and come from node addresses.
      if (request.path === `${this._prefix}/health/live` || request.path === `${this._prefix}/health/ready`) {
        return h.continue;
      }
      // OAuth 2.1 protected-resource metadata: discovery happens before the client has a token.
      if (request.path === '/.well-known/oauth-protected-resource') {
        return h.continue;
      }
      const result = await TransportSecurity.authenticate(this._networkGuard, (headers) => this._authenticate(headers),
        { socketAddress: request.info?.remoteAddress, headers: request.headers });
      if (!result.valid && result.status === 403) {
        const reason = result.reason;
        const body = request.path.startsWith(`${this._prefix}/v1/messages`)
          ? { type: 'error', error: { type: 'permission_error', message: reason } }
          : request.path.startsWith(`${this._prefix}/v1/`)
          ? { error: { message: reason, type: 'permission_error', param: null, code: result.code } }
          : { error: reason, code: result.code };
        return h.response(body).code(403).takeover();
      }
      if (!result.valid) {
        const reason = result.reason || 'Unauthorized';
        const meta = this._ai.oauthResourceMetadata;
        const challenge = meta ? `Bearer resource_metadata="${String(meta.resource).replace(/\/+$/, '')}/.well-known/oauth-protected-resource"` : null;
        const body = request.path.startsWith(`${this._prefix}/v1/messages`)
          ? { type: 'error', error: { type: 'authentication_error', message: reason } }
          : request.path.startsWith(`${this._prefix}/v1/`)
          ? { error: { message: result.reason || 'Unauthorized', type: 'authentication_error', param: null, code: 'invalid_api_key' } }
          : { error: result.reason || 'Unauthorized' };
        const response = h.response(body).code(401);
        if (challenge) response.header('WWW-Authenticate', challenge);
        return response.takeover();
      }
      request.app.authResult = result;   // stored for _metadata(req)
      return h.continue;
    });
  }

  async _authenticate(headers) {
    if (this._authenticationService) {
      return this._authenticationService.authenticate(headers);
    }
    return { valid: true };
  }

  /**
   * Builds metadata from the authenticated principal stored on the request.
   * Passed to every AiGateway method for authorization and audit purposes.
   * Shape: { origin, connection, host, hopCount, taskId }.
   *
   * @param {object} req - Hapi request object.
   * @returns {object} metadata
   */
  _metadata(req) {
    const principal = req.app?.authResult?.principal ?? {};
    // Raw inbound bearer, kept non-enumerable (never traced/serialized) — only
    // forwarded by MCP connections configured with `propagateAuth: true`
    // (see CallerCredentials / McpGateway.callTool). Only attached once the
    // request actually authenticated, never for an anonymous caller.
    const transportBearer = req.app?.authResult?.valid ? CallerCredentials.bearerFromHeaders(req.headers) : null;
    return this._identityResolver.resolve({ principal, sessionId: null, hostInfo: this._extractHostInfo(req), transportBearer });
  }

  /**
   * Network origin of this HTTP request — audit-only
   * (`metadata.host`). Same shape/reasoning as
   * AiGatewayWebSocketAdapter._extractHostInfo(), using Hapi's `req.info`
   * instead of a raw Node `req.socket`.
   *
   * @param {object} req - Hapi request object.
   * @returns {object}
   */
  _extractHostInfo(req) {
    const remoteIp = TransportSecurity.clientIp(this._networkGuard, req.info?.remoteAddress, req.headers ?? {});
    const info = {
      protocol: this._tls ? 'https' : 'http',
      remoteIp,
      remotePort: req.info?.remotePort ?? null,
      podId: process.env.HOSTNAME ?? 'local'
    };
    const clientCert = this._tls ? TransportSecurity.clientCert(req.raw?.req?.socket) : null;
    if (clientCert) info.clientCert = clientCert;
    return info;
  }
};