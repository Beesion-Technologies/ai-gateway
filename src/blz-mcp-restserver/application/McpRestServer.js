// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../blz-ai-gateway/application/helper/Log.js').get('McpRestServer');
const axios = require('axios');
const FormData = require('form-data');
const Transformers = require('./helper/Transformers.js');
const { wrapAxiosWithRetry, isRepeatableRequestError } = require('../../shared/RetryPolicy.js');

/**
 * McpRestServer — MCP server that exposes REST services as MCP tools.
 *
 * Services are registered via Swagger/OpenAPI — the server fetches the spec,
 * generates MCP tool definitions, and persists them in MongoDB.
 * Tool calls are routed to the correct service, the request is built from
 * the tool arguments, and the response is transformed back to MCP format.
 *
 * Supports three transports (all handled through the same interface):
 *   HTTP/SSE  — via handleMessage() + session management
 *   WebSocket — via handleMessage()
 *   stdio     — via McpServerStdioAdapter (no session management)
 *
 * Auth B — authenticating against backend REST services:
 *   Delegated entirely to AuthResolver with the following priority:
 *     1. __auth_* arguments in the tool call   (all transports)
 *     2. HTTP headers forwarded by the adapter  (HTTP/SSE, WebSocket)
 *     3. Environment variables                  (primary for stdio)
 *     4. Credentials stored in the service auth config (MongoDB)
 *
 * Service auth config shape (passed to registerService):
 *   Bearer  : { type: 'bearer',  token?: string,    tokenEnv?: string }
 *   Basic   : { type: 'basic',   username?: string, password?: string,
 *                                usernameEnv?: string, passwordEnv?: string }
 *   API Key : { type: 'apikey',  header: string,    value?: string, valueEnv?: string }
 *   None    : omit auth field (or pass null) — open, no auth injected
 */
module.exports = class McpRestServer {

  /**
   * @param {object} [opts]
   * @param {object} [opts.sessionRepository] - Redis repository for HTTP/SSE session management.
   * @param {object} [opts.authResolver]      - Resolves Auth B credentials from args, headers, env, or config.
   * @param {string} [opts.prefix]            - Prefix for MongoDB collection names. e.g. 'Billing'
   * @param {object} [opts.helpers]           - Utility helpers. Must expose resolveEnvDeep(obj).
   * @param {number} [opts.timeout]           - Timeout for HTTP requests in milliseconds.
   * @param {object} [opts.authenticationService] - Auth A — gates McpRestServer's OWN
   *   HTTP surface (admin API + MCP protocol transports). Not to be confused with
   *   `authResolver` (Auth B — credentials injected into calls to registered downstream
   *   REST services). Omit for open access.
   * @param {object} [opts.telemetry] - ITelemetryAdapter (see blz-ai-gateway's
   *   TelemetryResolver). Omit for a NoopTelemetryAdapter-equivalent (no-op tracing).
   * @param {string[]} [opts.trustedCallerUsernames=[]] - Usernames (as authenticated
   *   by `authenticationService` on the MCP transport) allowed to forward an end
   *   user's token in `_meta.authorization` — typically the AI Gateway's own
   *   service account. From anyone else `_meta.authorization` is ignored, so an
   *   arbitrary MCP client can't replace a service's configured credential.
   *   Empty (default) → `_meta.authorization` is never honored.
   * @param {string} [opts.standaloneService] - Single-service mode (the embedded MCP server of a
   *   generated system): tools of this service are published WITHOUT the '{service}__' prefix, as
   *   any standard MCP server does ('getOrder', not 'MsOrders__getOrder'); callers (e.g. an AI
   *   Gateway, which adds its own prefix) use those bare names. Internally tools keep the prefixed
   *   name, so registration, storage and routing are unchanged. Omit for the usual multi-service naming.
   */
  constructor(opts = {}) {
    this._serviceRepository  = opts.serviceRepository;
    this._toolRepository     = opts.toolRepository;
    this._promptRepository   = opts.promptRepository;
    this._resourceRepository = opts.resourceRepository;
    this._helpers            = opts.helpers;
    this._sessionRepository  = opts.sessionRepository  || null;
    this._authResolver       = opts.authResolver       || null;
    this._authenticationService = opts.authenticationService || null;
    this._telemetry          = opts.telemetry          || null;
    this._trustedCallerUsernames = Array.isArray(opts.trustedCallerUsernames) ? opts.trustedCallerUsernames.map(String) : [];
    this._standaloneService  = opts.standaloneService  || null;
    this._healthTimer        = null;
    this._timeout            = opts.timeout            || 120000;
    // Retries up to twice (3 attempts total) reads that failed with a network error or a 5xx, and any
    // call that never reached the REST service. A POST that did reach it is not repeated: it may have
    // been done (a duplicated payment arrangement), and a saturated service would get three times the load.
    this._client             = wrapAxiosWithRetry(axios.create({ timeout: this._timeout }), { retries: 2, isRetryable: isRepeatableRequestError });
    this._transformers       = new Map();  // serviceName → Transformers instance (in-memory cache)
  }

  /**
   * Enables persistent storage for all repositories.
   *
   * @param {object} opts
   * @param {object} opts.mongoDbConnection - Active MongoDB connection (services, tools, prompts, resources).
   * @param {object} [opts.redisConnection] - Active Redis connection (sessions — HTTP/SSE only).
   */
  setPersistConnections({ mongoDbConnection, redisConnection }) {
    if (this._serviceRepository) this._serviceRepository.Connection = mongoDbConnection;
    if (this._toolRepository) this._toolRepository.Connection = mongoDbConnection;
    if (this._promptRepository) this._promptRepository.Connection = mongoDbConnection;
    if (this._resourceRepository) this._resourceRepository.Connection = mongoDbConnection;
    if (this._sessionRepository) this._sessionRepository.Connection = redisConnection;
  }

  // ─── Services ──────────────────────────────────────────────────────────────

  /**
   * Returns all registered services.
   *
   * @returns {Promise<object[]>}
   */
  async listServices() { return this._serviceRepository.list(); }

  /**
   * Offset-based search over registered services.
   *
   * @param {object}   [opts]
   * @param {string}   [opts.name]        - Partial, case-insensitive match on service name.
   * @param {string}   [opts.description] - Partial, case-insensitive match on description.
   * @param {string[]} [opts.tags]        - Filter by tags.
   * @param {number}   [opts.limit=20]
   * @param {number}   [opts.offset=0]
   * @param {'simple'} [opts.view]        - 'simple' returns only name and description.
   * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
   */
  async searchServices({ name, description, tags, limit = 20, offset = 0, view }) {
    return this._serviceRepository.search({ name, description, tags, limit, offset, view });
  }

  /**
   * Returns a service config by name.
   *
   * @param {string} name - Service name.
   * @returns {Promise<object|null>}
   */
  async getService(name) { return this._serviceRepository.get(name); }

  /**
   * Persists a service config document.
   *
   * @param {object} service - Service document to save.
   * @returns {Promise<void>}
   */
  async saveService(service) { return this._serviceRepository.save(service); }

  /**
   * Deletes a service and all its associated tools from MongoDB.
   *
   * @param {string} name - Service name.
   * @returns {Promise<this>}
   */
  async deleteService(name) {
    await this._serviceRepository.delete(name);
    await this.deleteTools(name);
    return this;
  }

  // ─── Tools ─────────────────────────────────────────────────────────────────

  /**
   * Lists MCP tools from all healthy services with cursor-based pagination.
   * Tools belonging to services marked as unhealthy are excluded.
   * Returns only name, description, and inputSchema — no internal fields.
   *
   * @param {object} [opts]
   * @param {string} [opts.cursor] - Pagination cursor.
   * @returns {Promise<{ tools: object[], nextCursor?: string }>}
   */
  async listTools(opts) {
    const list = await this._toolRepository.list(opts);
    // One lookup per distinct service, not per tool: a page holds up to 100 tools of a
    // handful of services, and each service document carries its whole OpenAPI spec
    // (hundreds of KB), so reading it once per tool made tools/list take tens of seconds.
    // Only `healthy` is needed here, so the spec is not read at all: against a remote
    // MongoDB the full documents cost ~1 s per page, the projected ones ~0.3 s.
    const serviceNames = [...new Set(list.records.map(t => t.name.split('__')[0]))];
    const services = await Promise.all(serviceNames.map(name =>
      this._serviceRepository.get(name, { projection: { _id: 0, healthy: 1 } })));
    const unhealthy = new Set(serviceNames.filter((name, i) => services[i]?.healthy === false));
    const healthy = list.records.filter(t => !unhealthy.has(t.name.split('__')[0]));
    const sanitized = healthy.map(t => ({
      name: this._publicToolName(t.name),
      description: t.description || '',
      inputSchema: t.inputSchema || { type: 'object', properties: {} }
    }));
    const result = { tools: sanitized };
    if (list.nextCursor) result.nextCursor = list.nextCursor;
    return result;
  }

  /**
 * Offset-based search over registered tools.
 *
 * @param {object}   [opts]
 * @param {string}   [opts.name]        - Partial, case-insensitive match on tool name.
 * @param {string}   [opts.description] - Partial, case-insensitive match on description.
 * @param {string[]} [opts.tags]        - Filter by tags.
 * @param {number}   [opts.limit=20]
 * @param {number}   [opts.offset=0]
 * @param {'simple'} [opts.view]        - 'simple' returns only name and description.
 * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
 */
  async searchTools({ groupName, name, description, tags, enabled, limit = 20, offset = 0, view }) {
    return this._toolRepository.search({ groupName, name, description, tags, enabled, limit, offset, view });
  }

  /**
   * Returns a single tool definition by name.
   *
   * @param {string} name - Tool name (prefixed with service name, e.g. 'billing__getInvoice').
   * @returns {Promise<object|null>}
   */
  async getTool(name) {
    const tool = await this._toolRepository.get(this._qualifyToolName(name));
    return (tool && this._standaloneService) ? { ...tool, name: this._publicToolName(tool.name) } : tool;
  }

  /**
   * Persists a single tool definition.
   *
   * @param {object} tool - Tool document to save.
   * @returns {Promise<void>}
   */
  async saveTool(tool) {
    return this._toolRepository.save(tool);
  }

  /**
   * Deletes a single tool by name.
   *
   * @param {string} name - Tool name.
   * @returns {Promise<void>}
   */
  async deleteTool(name) { return this._toolRepository.delete(name); }

  /**
   * Deletes all tools belonging to a service.
   * Called automatically by deleteService().
   *
   * @param {string} groupName - Group name used as the tool group key.
   * @returns {Promise<void>}
   */
  async deleteTools(groupName) { return this._toolRepository.deleteByGroup(groupName); }

  // ─── Resources ─────────────────────────────────────────────────────────────

  /**
   * Lists registered MCP resources with cursor-based pagination.
   *
   * @param {object} [opts]
   * @param {string} [opts.cursor] - Pagination cursor.
   * @returns {Promise<{ resources: object[], nextCursor?: string }>}
   */
  async listResources(opts) {
    const result = await this._resourceRepository.list(opts);
    return { resources: result.records, ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}) };
  }

  /**
* Offset-based search over registered resources.
*
* @param {object}   [opts]
* @param {string}   [opts.name]        - Partial, case-insensitive match on resource name.
* @param {string}   [opts.description] - Partial, case-insensitive match on description.
* @param {string[]} [opts.tags]        - Filter by tags.
* @param {boolean}  [opts.enabled]     - Filter by enabled status.
* @param {number}   [opts.limit=20]
* @param {number}   [opts.offset=0]
* @param {'simple'} [opts.view]        - 'simple' returns only name and description.
* @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
*/
  async searchResources({ name, description, tags, enabled, limit = 20, offset = 0, view }) {
    return this._resourceRepository.search({ name, description, tags, enabled, limit, offset, view });
  }

  /**
   * Returns a resource definition by URI.
   *
   * @param {string} uri - Resource URI.
   * @returns {Promise<object|null>}
   */
  async getResource(uri) { return this._resourceRepository.getResource(uri); }

  /**
   * Persists a resource definition.
   *
   * @param {object} resource - Resource document to save.
   * @returns {Promise<void>}
   * @private
   */
  async _saveResource(resource) { return this._resourceRepository.save(resource); }

  /**
   * Deletes a resource by URI.
   *
   * @param {string} uri - Resource URI.
   * @returns {Promise<void>}
   * @private
   */
  async _deleteResource(uri) { return this._resourceRepository.delete(uri); }

  // ─── Prompts ───────────────────────────────────────────────────────────────

  /**
   * Lists registered MCP prompts with cursor-based pagination.
   *
   * @param {object} [opts]
   * @param {string} [opts.cursor] - Pagination cursor.
   * @returns {Promise<{ prompts: object[], nextCursor?: string }>}
   */
  async listPrompts(opts) {
    const result = await this._promptRepository.list(opts);
    return { prompts: result.records, ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}) };
  }

  /**
* Offset-based search over registered prompts.
*
* @param {object}   [opts]
* @param {string}   [opts.name]        - Partial, case-insensitive match on prompt name.
* @param {string}   [opts.description] - Partial, case-insensitive match on description.
* @param {string[]} [opts.tags]        - Filter by tags.
* @param {boolean}  [opts.enabled]     - Filter by enabled status.
* @param {number}   [opts.limit=20]
* @param {number}   [opts.offset=0]
* @param {'simple'} [opts.view]        - 'simple' returns only name and description.
* @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
*/
  async searchPrompts({ name, description, tags, enabled, limit = 20, offset = 0, view }) {
    return this._promptRepository.search({ name, description, tags, enabled, limit, offset, view });
  }

  /**
   * Returns a prompt definition document by name.
   *
   * @param {string} name - Prompt name.
   * @returns {Promise<object|null>}
   */
  async getPromptDoc(name) { return this._promptRepository.get(name); }

  /**
   * Persists a prompt definition.
   *
   * @param {object} prompt - Prompt document to save.
   * @returns {Promise<void>}
   * @private
   */
  async _savePrompt(prompt) { return this._promptRepository.save(prompt); }

  /**
   * Deletes a prompt definition by name.
   *
   * @param {string} name - Prompt name.
   * @returns {Promise<void>}
   * @private
   */
  async _deletePrompt(name) { return this._promptRepository.delete(name); }

  // ─── Service registration ──────────────────────────────────────────────────

  /**
   * Registers a REST service by fetching its Swagger/OpenAPI spec and generating MCP tools.
   * The spec is parsed and compiled by Transformers, which produce tool definitions
   * stored in MongoDB. A Transformers instance is cached in memory for fast tool calls.
   *
   * @param {object}        config
   * @param {string}        config.name              - Unique service name. Used as the tool name prefix.
   * @param {string|object} config.swaggerUrl         - URL to fetch the Swagger spec, or the spec object directly.
   * @param {string}        config.baseUrl            - Base URL for REST requests. e.g. 'https://api.example.com'
   * @param {object}        [config.auth]             - Auth B config for this service.
   * @param {string}         config.auth.type         - 'bearer' | 'basic' | 'apikey'
   *
   * Bearer (static value or env var — runtime __auth_* args take precedence):
   * @param {string}        [config.auth.token]       - Static token value.
   * @param {string}        [config.auth.tokenEnv]    - Env var name that holds the token.
   *
   * Basic:
   * @param {string}        [config.auth.username]
   * @param {string}        [config.auth.password]
   * @param {string}        [config.auth.usernameEnv]
   * @param {string}        [config.auth.passwordEnv]
   *
   * API Key:
   * @param {string}        [config.auth.header]      - Header name. e.g. 'X-Api-Key'
   * @param {string}        [config.auth.value]       - Static value.
   * @param {string}        [config.auth.valueEnv]    - Env var name that holds the value.
   *
   * @param {object}        [config.transformConfig]  - Optional transform config forwarded to Transformers.
   * @returns {Promise<{ tools: object[], skipped: object[] }>}
   */
  async registerService({ name, swaggerUrl, baseUrl, auth, transformConfig }) {
    let swagger, _swaggerUrl;
    if (typeof swaggerUrl === 'string') {
      const res = await this._client.get(swaggerUrl);
      swagger = res.data;
      _swaggerUrl = swaggerUrl;
    } else if (typeof swaggerUrl === 'object') {
      swagger = swaggerUrl;
      _swaggerUrl = null;
    } else {
      throw new Error('Invalid swaggerUrl: must be a URL string or a swagger object');
    }

    const now = new Date();

    const service = {
      name,
      baseUrl,
      swaggerUrl: _swaggerUrl,
      swagger,
      auth: auth || null,
      transformConfig: transformConfig || null,
      registeredAt: now,
      healthy: true,
      lastCheck: now
    };

    await this.saveService(service);
    return this.refreshTools(name);
  }

  async refreshTools(serviceName) {
    const now = new Date();
    const service = await this.getService(serviceName);
    if (!service) throw new Error(`Service not found: ${serviceName}`);

    // Recompile the transformers and regenerate tools from the persisted swagger spec.
    const transformers = new Transformers();
    await transformers.compile(service.swagger, service.transformConfig || null, serviceName);
    this._transformers.set(serviceName, transformers);

    const { tools, skipped } = transformers.getTools();

    const { items: previousTools } = await this._toolRepository.search({ groupName: serviceName });

    const previousToolMap = new Map(previousTools.map(t => [t.name, t]));
    const newToolNames = new Set(tools.map(t => t.name));

    const deletedTools = previousTools
      .filter(t => !newToolNames.has(t.name))
      .map(t => ({ ...t, deleted: true, enabled: false, updatedAt: now }));

    const upsertedTools = tools.map(t => {
      const existing = previousToolMap.get(t.name);
      return {
        ...t,
        groupName: serviceName,
        enabled: existing ? existing.enabled : true,
        deleted: false,
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now
      };
    });

    if (deletedTools.length > 0) await this._toolRepository.saveMany(deletedTools);
    await this._toolRepository.saveMany(upsertedTools);

    return { tools: upsertedTools, skipped };
  }

  /**
   * Returns the Transformers instance for a service, building it from the
   * persisted swagger spec if not already cached in memory.
   *
   * @param {string} serviceName
   * @returns {Promise<Transformers>}
   * @throws {Error} If the service is not registered.
   * @private
   */
  async _getTransformers(serviceName) {
    if (this._transformers.has(serviceName)) {
      return this._transformers.get(serviceName);
    }
    const service = await this.getService(serviceName);
    if (!service) throw new Error(`Service not found: ${serviceName}`);
    const transformers = new Transformers();
    await transformers.compile(service.swagger, service.transformConfig || null, serviceName);
    this._transformers.set(serviceName, transformers);
    return transformers;
  }

  // ─── Auth A ────────────────────────────────────────────────────────────────

  /**
   * Delegates authentication to the configured AuthenticationService.
   * Transport adapters (McpRestServerAdminHttpAdapter, McpServerHttp(Sse)Adapter
   * when mounted on this instance) call this before dispatching any request.
   * Returns { valid: true } (open access) if none is configured.
   *
   * @param {object} headers - Raw HTTP headers from the incoming request.
   * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
   */
  async authenticate(headers) {
    if (!this._authenticationService) return { valid: true };
    return this._authenticationService.authenticate(headers);
  }

  /**
   * `_meta.authorization` of a tools/call, only when the MCP connection it came
   * on is authenticated (`authenticationService`, on the headers the transport
   * captured: SSE-open / WebSocket handshake) as one of `trustedCallerUsernames`.
   * Otherwise null — the request is served as if it carried none (same as
   * before `_meta.authorization` existed), never with the forwarded token.
   *
   * @param {object|null} requestMeta - `params._meta` of the MCP request.
   * @param {object}      headers     - Transport headers of the MCP connection.
   * @returns {Promise<string|null>}
   * @private
   */
  async _trustedCallerAuthorization(requestMeta, headers = {}) {
    const authorization = requestMeta?.authorization;
    if (typeof authorization !== 'string' || !authorization) return null;

    let username = null;
    if (this._authenticationService && this._trustedCallerUsernames.length) {
      const authResult = await this.authenticate(headers).catch(() => null);
      const p = authResult?.valid ? (authResult.principal ?? {}) : {};
      username = p.preferred_username ?? p.username ?? p.sub ?? null;
      if (username && this._trustedCallerUsernames.includes(String(username))) return authorization;
    }
    log.warn(`_meta.authorization ignored: caller ${username ? `"${username}"` : '(unauthenticated)'} is not in trustedCallerUsernames`);
    return null;
  }

  /**
   * `headers` minus the header(s) of this server's own static transport
   * credential (`authenticationService.credentialHeaders` — `local` adapter).
   * JWT adapters (keycloak, azure…) expose none: the caller's token there is
   * its own identity and may legitimately be what the backend expects.
   *
   * @param {object} headers
   * @returns {object}
   * @private
   */
  _withoutTransportCredential(headers = {}) {
    const names = this._authenticationService?.credentialHeaders;
    if (!Array.isArray(names) || !names.length) return headers;
    const drop = new Set(names.map(n => String(n).toLowerCase()));
    return Object.fromEntries(Object.entries(headers).filter(([k]) => !drop.has(k.toLowerCase())));
  }

  // ─── MCP — tools/call ──────────────────────────────────────────────────────

  /**
   * Executes a tool call by routing it to the correct registered service.
   *
   * Flow:
   *   1. Parse service name and original tool name from the prefixed tool name.
   *   2. Load and env-resolve the service config.
   *   3. Resolve Auth B credentials via AuthResolver.
   *   4. Build the HTTP request from tool arguments via Transformers.
   *   5. Execute the request and transform the response.
   *
   * Auth B resolution order:
   *   1. __auth_* arguments in args     — any transport
   *   2. HTTP headers forwarded          — HTTP/SSE, WebSocket
   *   3. Environment variables           — primary for stdio
   *   4. service.auth config in MongoDB — fallback
   *
   * @param {{ name: string, arguments?: object }} payload
   * @param {{ headers?: object }}                [options]
   * @returns {Promise<{ content: Array<{ type: string, text: string }>, isError?: boolean }>}
   */
  async callTool({ name, arguments: rawArgs = {}, _meta: requestMeta = null }, { headers = {} } = {}) {
    // .traceparent rides either as a real HTTP header (httpSse — a genuine
    // per-request POST) or, for transports with no per-call header channel
    // (webSocket/stdio, and the official MCP SDK's callTool() on httpSse),
    // as a reserved __trace_traceparent argument (see McpGateway.callTool()
    // in blz-ai-gateway) — stripped here before it reaches
    // AuthResolver/the backend request, same treatment __auth_* already gets.
    const { __trace_traceparent, ...args } = rawArgs;
    const incomingTraceparent = headers.traceparent || __trace_traceparent || null;
    const span = this._telemetry?.startSpan('mcp.tool.call', { 'tool.name': name }, incomingTraceparent);
    const traceparent = span ? this._telemetry.getTraceParent(span) : incomingTraceparent;

    const { serviceName, originalName } = this._parseToolName(this._qualifyToolName(name));
    const service = await this.getService(serviceName);
    if (!service) {
      span?.setStatus('ERROR');
      span?.end();
      return this._errorResult(`Service "${serviceName}" not registered`);
    }

    // Resolve ${ENV_VAR} placeholders in the service config before use.
    const _service = this._helpers.resolveEnvDeep(service);
    let request = null;
    try {
      // `_meta.authorization` — the original caller's own token, forwarded per
      // call by the AI Gateway (connection with propagateAuth) on the MCP
      // request itself, the same channel the error goes back on
      // (`_meta.upstream`, see _errorResult()). Honored only from a trusted
      // caller (see _trustedCallerAuthorization()).
      const callerAuthorization = await this._trustedCallerAuthorization(requestMeta, headers);
      // The MCP connection's own static credential (authentication: local) is
      // this server's secret: never Auth B, never forwarded to the backend.
      const backendHeaders = this._withoutTransportCredential(headers);
      const { authHeaders, cleanArgs } = this._authResolver.resolve(_service.auth, args, backendHeaders, { callerAuthorization });
      const transformers = await this._getTransformers(serviceName);
      request = await transformers.buildRequest(originalName, cleanArgs);
      if (!request) {
        span?.setStatus('ERROR');
        span?.end();
        return this._errorResult(`Tool "${originalName}" not found in "${serviceName}"`);
      }

      const { status, data: rawData, wwwAuthenticate } = await this._executeRequest(request, _service.baseUrl, backendHeaders, authHeaders, traceparent);

      // ── HTTP error handling ──────────────────────────────────────────────
      // If the status is not 2xx, check whether the operation has an errorMapping
      // for this specific status code. If it does, apply the mapping and return
      // a normal (non-error) MCP result so the LLM can act on the structured
      // message. If there is no matching errorMapping, propagate as an error.
      if (status < 200 || status >= 300) {
        const errorResponse = await transformers.transformErrorResponse(originalName, status, rawData);
        if (errorResponse !== null) {
          span?.setAttribute('http.response.status_code', status);
          span?.setStatus('OK');
          span?.end();
          return { content: [{ type: 'text', text: JSON.stringify(errorResponse) }] };
        }
        const errorMessage = `HTTP ${status}: ${JSON.stringify(rawData)}`;
        log.error(`Error calling tool "${name}": HTTP ${status}`, { tool: name, method: request?.method, path: request?.path ?? request?.url, status });
        if (log.isLevelEnabled('debug')) log.debug(`Error calling tool "${name}": request: ${JSON.stringify(request)}, error: ${errorMessage}`);
        span?.setAttribute('http.response.status_code', status);
        span?.setStatus('ERROR');
        span?.end();
        // The backend's own status rides along so the gateway can answer its
        // consumer with the same one (e.g. 401 → refresh the token and retry).
        return this._errorResult(errorMessage, { status, source: 'backend', ...(wwwAuthenticate ? { wwwAuthenticate } : {}) });
      }

      const response = await transformers.transformResponse(originalName, rawData);
      span?.setAttribute('http.response.status_code', status);
      span?.setStatus('OK');
      span?.end();
      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    } catch (error) {
      const errorMessage  = `request:  ${request ? JSON.stringify(request) : 'EMPTY'}, error: ${error.message}`;
      log.error(`Error calling tool "${name}": ${error.message}`, { tool: name, method: request?.method, path: request?.path ?? request?.url, err: error });
      if (log.isLevelEnabled('debug')) log.debug(`Error calling tool "${name}": ${errorMessage}`);
      span?.recordException(error);
      span?.setStatus('ERROR');
      span?.end();
      return this._errorResult(errorMessage, this._upstreamForException(error));
    }
  }

  /**
   * Upstream status for a callTool() failure that never got an HTTP response:
   * no credentials to call the backend with → 401; backend timed out → 504;
   * backend unreachable → 502. Anything else (a bug, a bad tool definition)
   * carries no status and stays a plain error result.
   * @private
   */
  _upstreamForException(error) {
    if (error?.code === 'AUTH_MISSING_CREDENTIALS') return { status: 401, source: 'mcp-rest-server' };
    if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return { status: 504, source: 'backend' };
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH'].includes(error?.code)) return { status: 502, source: 'backend' };
    return null;
  }

  // ─── MCP — resources ───────────────────────────────────────────────────────

  /**
   * Registers a resource, making it available via resources/read.
   *
   * @param {object}   resource             - Resource definition.
   * @param {string}   resource.uri         - Unique resource URI.
   * @param {string}   resource.mimeType    - MIME type of the resource content.
   * @param {Function} [resource.read]      - Async function that returns the resource content.
   * @returns {Promise<this>}
   */
  async registerResource(resource) {
    await this._saveResource(resource);
    return this;
  }

  /**
   * Removes a registered resource.
   *
   * @param {string} uri - Resource URI.
   * @returns {Promise<this>}
   */
  async unregisterResource(uri) {
    await this._deleteResource(uri);
    return this;
  }

  /**
   * MCP resources/read — returns the content of a resource by URI.
   *
   * @param {string|{ uri: string }} params - URI string or object with uri field.
   * @returns {Promise<{ contents: Array<{ uri: string, mimeType: string, text: string }> }>}
   * @throws JSON-RPC -32602 if uri is missing.
   * @throws JSON-RPC -32601 if the resource is not found or has no reader.
   */
  async readResource(params) {
    const uri = typeof params === 'string' ? params : params?.uri;
    if (!uri) this._throw(-32602, 'Missing required param: uri');
    const resource = await this.getResource(uri);
    if (!resource) this._notFound(`Resource "${uri}" not found`);
    const text = typeof resource.read === 'function' ? await resource.read() : null;
    if (text === null) this._notFound(`Resource "${uri}" has no reader`);
    return {
      contents: [{
        uri,
        mimeType: resource.mimeType || 'text/plain',
        text: typeof text === 'string' ? text : JSON.stringify(text)
      }]
    };
  }

  /**
   * MCP resources/templates/list — returns an empty list (no templates supported).
   *
   * @returns {Promise<{ resourceTemplates: [] }>}
   */
  async listResourceTemplates() { return { resourceTemplates: [] }; }

  /**
   * MCP resources/subscribe — no-op (subscriptions are managed via session).
   *
   * @returns {Promise<{}>}
   */
  async subscribeResource() { return {}; }

  /**
   * MCP resources/unsubscribe — no-op (subscriptions are managed via session).
   *
   * @returns {Promise<{}>}
   */
  async unsubscribeResource() { return {}; }

  // ─── MCP — prompts ─────────────────────────────────────────────────────────

  /**
   * Registers a prompt, making it available via prompts/get.
   *
   * @param {object}   prompt               - Prompt definition.
   * @param {string}   prompt.name          - Unique prompt name.
   * @param {string}   [prompt.description]
   * @param {Function} [prompt.build]       - Async function that receives args and returns rendered prompt.
   * @param {object[]} [prompt.messages]    - Static messages array (used if build is not provided).
   * @returns {Promise<this>}
   */
  async registerPrompt(prompt) {
    await this._savePrompt(prompt);
    return this;
  }

  /**
   * Removes a registered prompt.
   *
   * @param {string} name - Prompt name.
   * @returns {Promise<this>}
   */
  async unregisterPrompt(name) {
    await this._deletePrompt(name);
    return this;
  }

  /**
   * MCP prompts/get entry point — delegates to buildPrompt().
   *
   * @param {object} [params]
   * @param {string} [params.name]      - Prompt name.
   * @param {object} [params.arguments] - Arguments to inject into the prompt template.
   * @returns {Promise<{ description?: string, messages: object[] }>}
   */
  async getPrompt(params = {}) {
    return this.buildPrompt(params.name, params.arguments || {});
  }

  /**
   * Builds and returns a rendered prompt by name with the given arguments.
   * If the prompt has a build(args) function, it is called to produce the messages.
   * Otherwise the stored messages array is returned directly.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @returns {Promise<{ description?: string, messages: object[] }>}
   * @throws JSON-RPC -32601 if the prompt is not found or has no builder.
   */
  async buildPrompt(name, args = {}) {
    const prompt = await this.getPromptDoc(name);
    if (!prompt) this._notFound(`Prompt "${name}" not found`);
    if (typeof prompt.build === 'function') return prompt.build(args);
    if (prompt.messages) return { description: prompt.description, messages: prompt.messages };
    this._notFound(`Prompt "${name}" has no builder`);
  }

  /**
   * MCP completion/complete — returns an empty completion result (not implemented).
   *
   * @returns {Promise<{ completion: { values: [], total: number, hasMore: boolean } }>}
   */
  async complete() { return { completion: { values: [], total: 0, hasMore: false } }; }

  /**
   * MCP logging/setLevel — validates a log level change request.
   * The actual log level is stored in the session by _dispatch.
   *
   * @param {object} [params]
   * @param {string} [params.level] - One of: debug | info | notice | warning | error | critical | alert | emergency
   * @returns {Promise<{}>}
   * @throws JSON-RPC -32602 if the level is not a valid MCP log level.
   */
  async setLoggingLevel(params = {}) {
    const VALID = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'];
    if (!VALID.includes(params?.level)) this._throw(-32602, `Invalid log level: "${params?.level}"`);
    return {};
  }

  // ─── Status & health ───────────────────────────────────────────────────────

  /**
   * Returns a summary of all registered services and their current health status.
   *
   * @returns {Promise<{ services: Array<{ name: string, baseUrl: string, authType: string, registeredAt: Date, lastCheck: Date }> }>}
   */
  async getStatus() {
    const { records: services } = await this.listServices();
    return {
      services: services.map(s => ({
        name: s.name,
        baseUrl: s.baseUrl,
        authType: s.auth?.type || 'none',
        registeredAt: s.registeredAt,
        lastCheck: s.lastCheck
      }))
    };
  }

  /**
   * Starts a background health check timer that polls each service's swaggerUrl.
   * Services that fail the check are marked as unhealthy and excluded from listTools().
   *
   * @param {number} [intervalMs=30000] - Poll interval in milliseconds.
   * @returns {this}
   */
  startHealthCheck(intervalMs = 30000) {
    this._healthTimer = setInterval(() => this._runHealthCheck(), intervalMs);
    return this;
  }

  /**
   * Stops the background health check timer.
   *
   * @returns {this}
   */
  stopHealthCheck() {
    if (this._healthTimer) { clearInterval(this._healthTimer); this._healthTimer = null; }
    return this;
  }

  /**
   * Polls each registered service's swaggerUrl and updates its healthy flag.
   * Services without a swaggerUrl are skipped silently.
   *
   * @returns {Promise<void>}
   * @private
   */
  async _runHealthCheck() {
    const services = await this.listServices();
    for (const service of services) {
      if (!service.swaggerUrl) continue;
      try {
        await this._client.get(service.swaggerUrl, { timeout: this._timeout });
        await this._updateHealth(service.name, true);
      } catch {
        await this._updateHealth(service.name, false);
        log.warn(`Service down: ${service.name}`);
      }
    }
  }

  /**
   * Updates the healthy flag and lastCheck timestamp for a service.
   *
   * @param {string}  name    - Service name.
   * @param {boolean} healthy - New health status.
   * @returns {Promise<void>}
   * @private
   */
  async _updateHealth(name, healthy) {
    const service = await this.getService(name);
    if (!service) return;
    service.healthy = healthy;
    service.lastCheck = new Date();
    await this.saveService(service);
  }

  // ─── Sessions (HTTP/SSE only) ──────────────────────────────────────────────

  /**
   * Creates a new session with the given TTL (seconds).
   * @param {object} session - Session document. Must include id.
   * @param {number} [ttl]   - TTL in seconds.
   */
  async createSession(session, ttl) { return this._sessionRepository.save(session, ttl); }

  /**
   * Returns a session by ID, or null if not found or expired.
   * @param {string} sessionId
   * @returns {Promise<object|null>}
   */
  async getSession(sessionId) { return this._sessionRepository.get(sessionId); }

  /**
   * Resets the TTL of an active session to keep it alive.
   * @param {string} sessionId
   * @param {number} [ttl]
   */
  async touchSession(sessionId, ttl) { return this._sessionRepository.touch(sessionId, ttl); }

  /**
   * Updates the log level stored on an active session.
   * @param {string} sessionId
   * @param {string} logLevel
   * @param {number} [ttl]
   */
  async setSessionLogLevel(sessionId, logLevel, ttl) { return this._sessionRepository.setLogLevel(sessionId, logLevel, ttl); }

  /**
   * Adds a resource URI to the subscription list of an active session.
   * @param {string} sessionId
   * @param {string} uri
   * @param {number} [ttl]
   */
  async addSessionSubscription(sessionId, uri, ttl) { return this._sessionRepository.addSubscription(sessionId, uri, ttl); }

  /**
   * Removes a resource URI from the subscription list of an active session.
   * @param {string} sessionId
   * @param {string} uri
   * @param {number} [ttl]
   */
  async removeSessionSubscription(sessionId, uri, ttl) { return this._sessionRepository.removeSubscription(sessionId, uri, ttl); }

  /**
   * Marks a session as closed. Closed sessions are rejected by _requireSession().
   * @param {string} sessionId
   * @param {number} [ttl]
   */
  async closeSession(sessionId, ttl) { return this._sessionRepository.markClosed(sessionId, ttl); }

  // ─── JSON-RPC protocol (HTTP/SSE transport) ────────────────────────────────

  /**
   * Transport-agnostic JSON-RPC 2.0 message handler for HTTP/SSE and WebSocket transports.
   * Notifications (no id field) are handled asynchronously and return null.
   * Requests are dispatched to _dispatch() and errors are mapped to JSON-RPC error responses.
   *
   * @param {object} message         - Parsed JSON-RPC 2.0 message.
   * @param {object} [headers={}]    - Incoming HTTP headers (used for session ID and auth forwarding).
   * @returns {Promise<object|null>} JSON-RPC response object, or null for notifications.
   */
  async handleMessage(message, headers = {}) {
    const sessionId = headers['mcp-session-id'] || null;

    if (!message || message.jsonrpc !== '2.0' || !message.method) {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }

    if (message.id === undefined || message.id === null) {
      await this._handleNotification(message.method, message.params || {}, sessionId).catch(() => { });
      return null;
    }

    const { id, method, params = {} } = message;
    try {
      const result = await this._dispatch(method, params, sessionId, headers);
      return this._ok(id, result);
    } catch (err) {
      if (err._rpcCode !== undefined) return this._err(id, err._rpcCode, err.message, err.data);
      log.error(`Internal error: ${err?.message}`, { err });
      return this._err(id, -32603, 'Internal error', err.message);
    }
  }

  /**
   * Validates incoming SSE request headers and confirms the session is active.
   * Called by the HTTP/SSE adapter before opening the event stream.
   *
   * @param {object} [headers={}]
   * @returns {Promise<{ ok: boolean, sessionId?: string, error?: string }>}
   */
  async validateSseHeaders(headers = {}) {
    const sessionId = headers['mcp-session-id'] || null;
    if (!sessionId) return { ok: false, error: 'Missing Mcp-Session-Id. Call initialize first.' };
    const session = await this.getSession(sessionId);
    if (!session || session.status !== 'active') return { ok: false, error: 'Unknown or closed session.' };
    return { ok: true, sessionId };
  }

  /**
   * Handles transport connection close — marks the session as closed if present.
   * Called by the HTTP/SSE or WebSocket adapter on disconnect.
   *
   * @param {object} [headers={}]
   * @returns {Promise<string|null>} The closed session ID, or null if no session was present.
   */
  async handleClose(headers = {}) {
    const sessionId = headers['mcp-session-id'] || null;
    if (sessionId) await this.closeSession(sessionId).catch(() => { });
    return sessionId;
  }

  // ─── Dispatcher ────────────────────────────────────────────────────────────

  /**
   * Routes a JSON-RPC method call to the appropriate handler.
   * Enforces session presence for stateful methods (tools/list, tools/call).
   * Throws JSON-RPC errors for unknown methods or missing required params.
   *
   * @param {string} method    - JSON-RPC method name.
   * @param {object} params    - Method parameters.
   * @param {string} sessionId - Active session ID (may be null for sessionless transports).
   * @param {object} headers   - Original request headers (forwarded for auth resolution).
   * @returns {Promise<object>} Method result.
   * @private
   */
  async _dispatch(method, params, sessionId, headers) {
    switch (method) {
      case 'initialize': return this._mcpInitialize(params, sessionId);
      case 'ping': return {};

      case 'tools/list': {
        await this._requireSession(sessionId);
        await this.touchSession(sessionId);
        return this.listTools({ cursor: params?.cursor });
      }

      case 'tools/call': {
        if (!params?.name) this._throw(-32602, 'Missing required param: name');
        await this._requireSession(sessionId);
        await this.touchSession(sessionId);
        return this.callTool(
          { name: params.name, arguments: params.arguments || {}, ...(params._meta ? { _meta: params._meta } : {}) },
          { headers }
        );
      }

      case 'tools/get': {
        if (!params?.name) this._throw(-32602, 'Missing required param: name');
        const tool = await this.getTool(params.name);
        if (!tool) this._throw(-32602, `Tool "${params.name}" not found`);
        return { tool };
      }

      case 'resources/list': return this.listResources({ cursor: params?.cursor });
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'resources/read': {
        if (!params?.uri) this._throw(-32602, 'Missing required param: uri');
        return this.readResource(params.uri);
      }
      case 'resources/subscribe': {
        if (!params?.uri) this._throw(-32602, 'Missing required param: uri');
        const session = await this._requireSession(sessionId);
        await this.addSessionSubscription(session.id, params.uri);
        return {};
      }
      case 'resources/unsubscribe': {
        if (!params?.uri) this._throw(-32602, 'Missing required param: uri');
        const session = await this._requireSession(sessionId);
        await this.removeSessionSubscription(session.id, params.uri);
        return {};
      }

      case 'prompts/list': return this.listPrompts({ cursor: params?.cursor });
      case 'prompts/get': {
        if (!params?.name) this._throw(-32602, 'Missing required param: name');
        return this.buildPrompt(params.name, params.arguments || {});
      }

      case 'logging/setLevel': {
        const VALID = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'];
        if (!VALID.includes(params?.level)) this._throw(-32602, `Invalid log level: "${params?.level}"`);
        const session = await this._requireSession(sessionId);
        await this.setSessionLogLevel(session.id, params.level);
        return {};
      }

      default:
        this._throw(-32601, `Unknown method: ${method}`);
    }
  }

  /**
   * Handles JSON-RPC notifications (messages without an id field).
   * Notifications do not produce a response.
   *
   * Supported notifications:
   *   initialized — client confirms the session is ready; touches the session TTL.
   *   cancelled   — client signals a request was cancelled; logged for observability.
   *
   * @param {string} method    - Notification method name.
   * @param {object} params    - Notification parameters.
   * @param {string} sessionId - Active session ID.
   * @returns {Promise<void>}
   * @private
   */
  async _handleNotification(method, params, sessionId) {
    switch (method) {
      case 'initialized':
        await this.touchSession(sessionId).catch(() => { });
        break;
      case 'cancelled':
        log.info(`cancelled requestId=${params?.requestId} reason=${params?.reason}`);
        break;
    }
  }

  /**
   * Handles the MCP initialize handshake.
   * Creates a new session and returns the server's capability declaration.
   * If a session ID is already present in the headers it is reused.
   *
   * @param {object} params                 - Initialize params from the client.
   * @param {string} params.protocolVersion - MCP protocol version the client supports.
   * @param {object} [params.capabilities]  - Client capability declaration.
   * @param {string} [sessionId]            - Existing session ID to reuse, or null to generate a new one.
   * @returns {Promise<object>} Server capability declaration including _sessionId.
   * @private
   */
  async _mcpInitialize(params, sessionId) {
    if (!params?.protocolVersion) this._throw(-32602, 'Missing required param: protocolVersion');
    const id = sessionId || this._generateSessionId();
    await this.createSession({ id, logLevel: 'info', clientCapabilities: params?.capabilities || {} });
    return {
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        logging: {}
      },
      serverInfo: { name: 'mcp-gateway', version: '1.0.0' },
      _sessionId: id
    };
  }

  // ─── HTTP execution ────────────────────────────────────────────────────────

  /**
   * Executes an HTTP request built by Transformers against the service base URL.
   *
   * Header merge order (later entries win):
   *   1. Sanitized incoming caller headers (host, content-length, etc. are stripped)
   *   2. Auth headers resolved by AuthResolver
   *   3. Transform-specific headers from the tool definition
   *   4. content-type — forced to application/json UNLESS the operation's swagger
   *      declared a multipart/form-data-only body (Transformers sets
   *      request.contentType in that case), in which case a FormData part is
   *      built instead and its own multipart boundary headers are used.
   *
   * @param {object} request          - Built request from Transformers (method, path, query, headers, body, contentType, binaryFields).
   * @param {string} baseUrl          - Service base URL.
   * @param {object} incomingHeaders  - Original caller headers (for non-auth passthrough).
   * @param {object} [authHeaders={}] - Resolved auth headers from AuthResolver.
   * @param {string} [traceparent]    - W3C traceparent for this call's span (see callTool()) —
   *                                    forwarded as a real header so the backend's own
   *                                    instrumentation (if any) can join the same trace.
   * @returns {Promise<object>} Raw response data from the service.
   * @private
   */
  async _executeRequest(request, baseUrl, incomingHeaders, authHeaders = {}, traceparent = null) {
    const queryString = Object.keys(request.query || {}).length
      ? '?' + new URLSearchParams(request.query).toString()
      : '';

    const skipHeaders = new Set([
      'host',
      'content-length',
      'transfer-encoding',
      'connection',
      'accept',
      'accept-language',
      'accept-encoding',
      'sec-fetch-mode',
      'pragma',
      'cache-control',
      'user-agent'
    ]);
    const sanitizedHeaders = Object.fromEntries(
      Object.entries(incomingHeaders || {}).filter(([k]) => !skipHeaders.has(k.toLowerCase()))
    );

    // multipart/form-data — file-upload operations (e.g. audio transcription).
    // Binary fields arrive as base64 strings in tool args (MCP args are JSON);
    // decode them back to a Buffer for the multipart part.
    let data = request.body || undefined;
    let contentTypeHeaders = { 'content-type': 'application/json' };
    if (request.contentType === 'multipart/form-data') {
      const form = new FormData();
      for (const [key, value] of Object.entries(request.body || {})) {
        if (value === undefined || value === null) continue;
        if (request.binaryFields?.includes(key)) {
          form.append(key, Buffer.from(value, 'base64'), { filename: key });
        } else {
          form.append(key, String(value));
        }
      }
      data = form;
      // All parts here are Buffers/strings (no streams), so length is always
      // computable synchronously — include it, some backends require it.
      contentTypeHeaders = { ...form.getHeaders(), 'content-length': form.getLengthSync() };
    }

    // Case-insensitive merge: incoming Node headers are lower-case
    // ('authorization') while resolved auth headers are not ('Authorization') —
    // a plain spread would keep BOTH and send two credentials to the backend.
    const headers = this._mergeHeaders(
      sanitizedHeaders,
      authHeaders,
      request.headers,
      contentTypeHeaders,
      traceparent ? { traceparent } : {}
    );

    const _request = {
      method: request.method,
      url: `${baseUrl}${request.path}${queryString}`,
      headers,
      data
    };

    try {
      const response = await this._client.request(_request);
      return { status: response.status, data: response.data };
    } catch (error) {
      // Axios throws on 4xx/5xx — capture status + body so callTool can apply
      // errorMapping instead of always propagating as an MCP error.
      if (error.response) {
        const wwwAuthenticate = error.response.headers?.['www-authenticate'] ?? null;
        return { status: error.response.status, data: error.response.data, ...(wwwAuthenticate ? { wwwAuthenticate } : {}) };
      }
      throw error; // network-level errors (timeout, DNS, etc.) still throw
    }
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────

  /**
   * Merges header objects left to right; a later key replaces an earlier one
   * regardless of case (HTTP header names are case-insensitive).
   * @private
   */
  _mergeHeaders(...sources) {
    const out = {};
    const keyOf = {};   // lower-case name → key currently used in `out`
    for (const src of sources) {
      for (const [k, v] of Object.entries(src || {})) {
        const lower = k.toLowerCase();
        if (keyOf[lower] !== undefined) delete out[keyOf[lower]];
        keyOf[lower] = k;
        out[k] = v;
      }
    }
    return out;
  }

  /**
   * Single-service mode (`standaloneService`): the stored, prefixed name of a published bare name.
   * A name that already carries the prefix is kept, so prefixed callers keep working.
   *
   * @param {string} name
   * @returns {string}
   * @private
   */
  _qualifyToolName(name) {
    if (!this._standaloneService || typeof name !== 'string') return name;
    const prefix = this._standaloneService + '__';
    return name.startsWith(prefix) ? name : prefix + name;
  }

  /**
   * Single-service mode (`standaloneService`): the published name of a stored tool, without
   * the '{service}__' prefix. Other names are returned as they are.
   *
   * @param {string} name
   * @returns {string}
   * @private
   */
  _publicToolName(name) {
    if (!this._standaloneService || typeof name !== 'string') return name;
    const prefix = this._standaloneService + '__';
    return name.startsWith(prefix) ? name.slice(prefix.length) : name;
  }

  /**
   * Splits a prefixed tool name into service name and original tool name.
   * Tool names follow the format: '{serviceName}__{originalName}'.
   *
   * @param {string} fullName - Prefixed tool name. e.g. 'billing__getInvoice'
   * @returns {{ serviceName: string, originalName: string }}
   * @private
   */
  _parseToolName(fullName) {
    const idx = fullName.indexOf('__');
    return {
      serviceName: fullName.slice(0, idx),
      originalName: fullName.slice(idx + 2)
    };
  }

  /**
   * Builds an MCP error tool result.
   *
   * @param {string} message - Human-readable error description.
   * @returns {{ content: Array<{ type: string, text: string }>, isError: true }}
   * @private
   */
  _errorResult(message, upstream = null) {
    const result = { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
    // `_meta` is MCP's slot for extra result data; the gateway (McpGateway.
    // callTool) turns `_meta.upstream.status` into its own response status.
    if (upstream) result._meta = { upstream };
    return result;
  }

  /**
   * Builds a JSON-RPC 2.0 success response.
   * @param {string|number} id
   * @param {object}        result
   * @returns {object}
   * @private
   */
  _ok(id, result) { return { jsonrpc: '2.0', id, result }; }

  /**
   * Builds a JSON-RPC 2.0 error response.
   * @param {string|number} id
   * @param {number}        code    - JSON-RPC error code.
   * @param {string}        message - Human-readable error message.
   * @param {*}             [data]  - Optional additional error data.
   * @returns {object}
   * @private
   */
  _err(id, code, message, data) {
    return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined && { data }) } };
  }

  /**
   * Throws a tagged error that handleMessage maps to a JSON-RPC error response.
   * @param {number} code    - JSON-RPC error code.
   * @param {string} message
   * @param {*}      [data]
   * @private
   */
  _throw(code, message, data) {
    const err = new Error(message);
    err._rpcCode = code;
    err.data = data;
    throw err;
  }

  /**
   * Throws a JSON-RPC -32601 (Method Not Found) error.
   * Used for missing resources, prompts, and tools.
   * @param {string} message
   * @private
   */
  _notFound(message) { this._throw(-32601, message); }

  /**
   * Generates a unique session ID using timestamp and random suffix.
   * @returns {string}
   * @private
   */
  _generateSessionId() { return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`; }

  /**
   * Validates that a session exists and is active.
   * Throws a JSON-RPC -32600 error if the session is missing or closed.
   *
   * @param {string} sessionId
   * @returns {Promise<object>} Active session document.
   * @throws JSON-RPC -32600 if session is missing, not found, or closed.
   * @private
   */
  async _requireSession(sessionId) {
    if (!sessionId) this._throw(-32600, 'Missing Mcp-Session-Id');
    const session = await this.getSession(sessionId);
    if (!session) this._throw(-32600, `Session "${sessionId}" not found`);
    if (session.status !== 'active') this._throw(-32600, `Session "${sessionId}" is closed`);
    return session;
  }
};