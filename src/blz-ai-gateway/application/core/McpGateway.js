// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const { PREAUTHORIZED } = require('./security/AccessPolicy.js');
const ForbiddenError = require('../helper/ForbiddenError.js');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const log = require('../helper/Log.js').get('McpGateway');
const jsonSchema = require('jsonschema');
const BlzDatetimes = require('@beesionllc/commons').BlzDatetimes;
const CallerCredentials = require('../helper/CallerCredentials.js');
const UpstreamError = require('../helper/UpstreamError.js');

/**
 * McpGateway — facade over multiple MCP server connections.
 *
 * Every method accepts an optional `metadata` param, forwarded unchanged
 * down to ConnectionService/the resolved MCP client. Shape:
 *   {
 *     origin:     { sessionId, username, roles } — whoever originated the call chain.
 *     connection: { sessionId, username, roles } | null — identity of this hop only, audit-only.
 *     hopCount:   number,
 *     taskId:     string | null
 *   }
 * `metadata.origin.sessionId` is the one field with real behavior today —
 * ConnectionService uses it to scope the client cache per user session for
 * session-scoped transports (e.g. websocket-reverse). Stateful transports
 * (http, stdio, websocket) receive `metadata` in their factory signature but
 * currently ignore it.
 *
 * Responsibilities:
 *   - Transport and connection lifecycle (via ConnectionService)
 *   - Tool/resource/prompt registration: on addConnection or updateConnection,
 *     fetches the capability list from the server, applies overrides, attaches
 *     the connection annotation, and persists in McpRepository
 *   - Routing: callTool resolves the owning connection from McpRepository
 *     via the tool's `annotations.connection` field
 *   - Admin search over tools, resources, and prompts
 *
 * Two-step setup:
 *   1. Register transports  — factories that create a client instance
 *   2. Add connections    — named instances created from a registered transport
 *
 * Example:
 *   gateway.addTransport('http',      (cfg) => new McpHttpClient(cfg));
 *   gateway.addTransport('websocket', (cfg) => new McpWebSocketClient(cfg));
 *   gateway.addTransport('stdio',     (cfg) => new McpStdioClient(cfg));
 *
 *   await gateway.addConnection({ name: 'billing', transport: 'http', url: 'http://localhost:8080' });
 *
 *   const { tools } = await gateway.listTools('billing');
 *   await gateway.callTool('billing__getInvoice', { id: '123' });
 *
 * Method sections (in order):
 *   1. Constructor & persistence setup
 *   2. Transport registry          — addTransport, removeTransport, listTransportNames
 *   3. Connection management     — addConnection, updateConnection, removeConnection, refreshConnection
 *   4. Connection introspection  — getConnection, listConnectionNames, hasConnection
 *   5. Tools                     — listTools, callTool, getTool, saveTool, searchTools
 *   6. Resources                 — listResources, readResource, saveResource, ...
 *   7. Prompts                   — listPrompts, getPrompt, savePrompt, searchPrompts
 *   8. Notifications             — on
 *   9. Misc MCP                  — ping, getStatus, setLogLevel, complete
 *  10. Authentication
 *  11. Internal helpers          — _client, _register, removeDollarKeys
 */
module.exports = class McpGateway {

  // ─── 1. Constructor & persistence setup ───────────────────────────────────

  /**
   * @param {object} connectionService        - Manages transport factories and connection clients.
   * @param {object} mcpRepository            - Persists and queries tools, resources, and prompts.
   * @param {object} overrideTools            - Applies tool overrides (description, inputSchema, outputSchema).
   * @param {object} [authenticationService]  - AuthenticationService instance. Null = open access.
   */
  constructor(connectionService, mcpRepository, overrideTools, authenticationService = null) {
    this._connectionService      = connectionService;
    this._mcpRepository          = mcpRepository;
    this._overrideTools          = overrideTools;
    this._authenticationService  = authenticationService;
  }

  /**
   * Enables persistent storage for connections and the MCP repository via MongoDB.
   * Must be called before any addConnection/updateConnection if persistence is required.
   *
   * @param {object} opts
   * @param {object} opts.mongoDbConnection - Active MongoDB connection instance.
   */
  setPersistConnections({ mongoDbConnection }) {
    this._connectionService.setPersistConnections({ mongoDbConnection });
    this._mcpRepository.Connection = mongoDbConnection;
  }

  // ─── 2. Transport registry ──────────────────────────────────────────────────

  /**
   * Registers a named transport factory.
   * The factory receives only the connection config — never runtime metadata.
   *
   * @param {string}   name    - Transport identifier. e.g. 'http', 'websocket', 'stdio'
   * @param {Function} factory - (config) => clientInstance
   * @returns {this}
   */
  addTransport(name, factory) {
    this._connectionService.addTransport(name, factory);
    return this;
  }

  /**
   * Removes a registered transport by name.
   *
   * @param {string} name
   * @returns {this}
   */
  removeTransport(name) {
    this._connectionService.removeTransport(name);
    return this;
  }

  /**
   * Returns the names of all registered transports.
   *
   * @returns {string[]}
   */
  listTransportNames() {
    return this._connectionService.listTransportNames();
  }

  // ─── 3. Connection management ─────────────────────────────────────────────

  /**
   * Adds a new MCP connection and immediately registers its capabilities
   * (tools, resources, prompts) into McpRepository.
   *
   * @param {object}   connection
   * @param {string}   connection.name
   * @param {string}   connection.transport
   * @param {string[]} connection.implements
   * @param {string}   [connection.prefix]
   * @returns {Promise<{ connection: string, registered: object, failed: object[] }>} See _register().
   */
  /**
   * MCP registry hooks, optional:
   *   inspector(tools) → { blocked: Map<name, categories>, flagged: Map<name, categories> } — tool poisoning
   *   onToolChanged({ connection, tool, diff }) — a tool's description/schema changed since the last registration
   *   flaggedNeedsApproval — a flagged tool puts its connection back to `pending`
   */
  /**
   * Authorization of tool calls (AccessPolicy). Set by McpGatewayBuilder / AiGatewayBuilder.
   * `false` = explicitly no RBAC (only for a process that authorizes on its own; logged).
   * Never set = calls are refused (fail closed), so forgetting the wiring can't open tools.
   */
  setAccessPolicy(policy) {
    this._accessPolicy = policy;
    if (policy) policy.setConnectionLookup?.((kind, name) => this._connectionOf(kind, name));
  }

  /** Whether everything this caller uses must be granted by role (AccessPolicy.isStrict). */
  isStrict(metadata) {
    return Boolean(this._accessPolicy && this._accessPolicy.isStrict?.(metadata));
  }

  /** @private The connection a tool, a resource (by URI) or a prompt belongs to. */
  async _connectionOf(kind, name) {
    const doc = kind === 'tools' ? (await this._mcpRepository.getTools([name], { view: 'simple' }))[0]
      : kind === 'resources' ? await this._mcpRepository.getResource(name)
      : await this._mcpRepository.getPrompt(name);
    return doc?.annotations?.connection ?? null;
  }

  /** @private A page of the stored resources or prompts that a strict caller's roles grant. */
  async _searchGranted(kind, search, { limit, offset, ...opts }, metadata) {
    limit = Number(limit) || 20;
    offset = Number(offset) || 0;
    const { items } = await search({ ...opts, limit: 100000, offset: 0 });
    const granted = await this._accessPolicy.filterGranted(kind, items, metadata);
    return { items: granted.slice(offset, offset + limit), total: granted.length, limit, offset };
  }

  /** @private A cursor page without what a strict caller may not use: it may come shorter. */
  async _grantedPage(kind, page, metadata) {
    if (!this.isStrict(metadata)) return page;
    const filter = kind === 'tools' ? 'filterTools' : 'filterGranted';
    const args = kind === 'tools' ? [page.tools, metadata] : [kind, page[kind], metadata];
    return { ...page, [kind]: await this._accessPolicy[filter](...args) };
  }

  /** The RBAC check callTool runs — for callers that must refuse before translating a call (tool transformations). */
  async requireToolAccess(name, metadata) {
    return this._requireToolAccess(name, metadata);
  }

  async _requireToolAccess(name, metadata) {
    if (this._accessPolicy === false) return;
    if (!this._accessPolicy) throw new ForbiddenError(`[McpGateway] no access policy configured: tool "${name}" refused`, 'TOOL_FORBIDDEN');
    await this._accessPolicy.requireTool(name, metadata);
  }

  setRegistry({ inspector = null, onToolChanged = null, flaggedNeedsApproval = false } = {}) {
    this._inspector = inspector;
    this._onToolChanged = onToolChanged;
    this._flaggedNeedsApproval = flaggedNeedsApproval;
    return this;
  }

  /** Description + input schema hash of a tool (schema history). */
  static schemaHash(tool) {
    return crypto.createHash('sha256').update(`${tool.description ?? ''}\u0000${JSON.stringify(tool.inputSchema ?? {})}`).digest('hex').slice(0, 16);
  }

  /** Whether saving `tool` over `stored` would change nothing (fields only the stored one has are kept by a save). */
  static _sameTool(stored, tool) {
    if (!stored) return false;
    // `deleted` is left out by the first registration and false in the next ones.
    const comparable = (t) => JSON.parse(JSON.stringify({ ...t, annotations: { ...t.annotations, deleted: Boolean(t.annotations?.deleted) } }));
    const plain = comparable(tool);
    const current = comparable(stored);
    return Object.keys(plain).every(key => isDeepStrictEqual(plain[key], current[key]));
  }

  /** What changed between two versions of a tool: description, added/removed properties, required. */
  static schemaDiff(before = {}, after = {}) {
    const props = (t) => Object.keys(t?.inputSchema?.properties ?? {});
    const req = (t) => [...(t?.inputSchema?.required ?? [])].sort().join(',');
    const b = new Set(props(before));
    const a = new Set(props(after));
    return {
      descriptionChanged: (before.description ?? '') !== (after.description ?? ''),
      propertiesAdded: [...a].filter(p => !b.has(p)),
      propertiesRemoved: [...b].filter(p => !a.has(p)),
      requiredChanged: req(before) !== req(after),
    };
  }

  async addConnection(connection, metadata = {}) {
    await this._connectionService.addConnection(connection);
    return this._register(connection, metadata);
  }

  /**
   * addConnection() for the boot. When the connection already has tools stored and nothing that
   * decides who may use them changed, its capabilities are refreshed in the background: the stored
   * ones serve meanwhile, so a slow server or database doesn't keep the gateway from starting.
   * Otherwise (first registration, in-memory repository…) it waits, like addConnection().
   *
   * @returns {Promise<{ background: boolean }>}
   */
  async bootConnection(connection, metadata = {}) {
    const previous = await this._connectionService.getConnection(connection.name);
    const same = Boolean(previous) && ['prefix', 'domain'].every(k => (previous[k] ?? null) === (connection[k] ?? null))
      && (previous.status ?? 'approved') === (connection.status ?? 'approved');
    const background = same && typeof this._mcpRepository.listToolNames === 'function'
      && (await this._mcpRepository.listToolNames({ connection: connection.name })).length > 0;
    if (!background) {
      await this.addConnection(connection, metadata);
      return { background: false };
    }
    await this._connectionService.addConnection(connection);
    this._register(connection, metadata)
      .then(r => log.info(`Capabilities of "${connection.name}" refreshed`, { registered: r.registered, failed: r.failed }))
      .catch(err => log.warn(`Could not refresh the capabilities of "${connection.name}": ${err.message}`, { err }));
    return { background: true };
  }

  /**
   * Updates an existing MCP connection config and re-registers all its capabilities.
   *
   * @param {object} connection
   * @returns {Promise<object>} Summary, see _register().
   */
  async updateConnection(connection, metadata = {}) {
    await this._connectionService.updateConnection(connection);
    return this._register(connection, metadata);
  }

  /**
   * Removes an MCP connection and deletes all its registered capabilities.
   *
   * @param {string} name
   * @returns {Promise<object>} Summary, see _register().
   */
  async removeConnection(name, metadata = {}) {
    await this._connectionService.removeConnection(name);
    await this._mcpRepository.deleteToolsByConnection(name);
    await this._mcpRepository.deleteResourcesByConnection(name);
    await this._mcpRepository.deletePromptsByConnection(name);
    return { connection: name };
  }

  /**
   * Names of every tool stored for a connection, disabled and no longer published included.
   *
   * @param {string} connectionName
   * @returns {Promise<string[]>}
   */
  async listStoredToolNames(connectionName) {
    if (typeof this._mcpRepository.listToolsByConnection !== 'function') return [];
    return (await this._mcpRepository.listToolsByConnection(connectionName)).map(t => t.name);
  }

  /**
   * Re-fetches and re-registers all capabilities for an existing connection.
   *
   * @param {string} connectionName
   * @returns {Promise<object>} Summary, see _register().
   */
  async refreshConnection(connectionName, metadata = {}) {
    const connection = await this._connectionService.getConnection(connectionName);
    if (!connection) throw Object.assign(new Error(`MCP connection "${connectionName}" not found`), { httpStatus: 404, code: 'MCP_CONNECTION_NOT_FOUND' });
    return this._register(connection, metadata);
  }

  // ─── 4. Connection introspection ──────────────────────────────────────────

  /**
   * Returns the stored config object for a connection by name.
   *
   * @param {string} name
   * @returns {Promise<object|null>}
   */
  async getConnection(name, metadata = {}) {
    return this._connectionService.getConnection(name);
  }

  async searchConnections(opts = {}, metadata = {}) {
    return this._connectionService.searchConnections(opts);
  }

  /**
   * Returns the names of all registered MCP connections.
   *
   * @returns {Promise<string[]>}
   */
  async listConnectionNames(metadata = {}) {
    return this._connectionService.listConnectionNames();
  }

  /**
   * Returns true if a connection with the given name exists.
   *
   * @param {string} name
   * @returns {Promise<boolean>}
   */
  async hasConnection(name, metadata = {}) {
    return this._connectionService.hasConnection(name);
  }

  // ─── 5. Tools ─────────────────────────────────────────────────────────────

  /**
   * Lists the tools from McpRepository (stored/cached list).
   * Scoped to one connection.
   *
   * @param {string} connectionName
   * @param {object} [opts]
   * @param {string} [opts.cursor]
   * @returns {Promise<{ tools: object[], nextCursor: string|null }>}
   */
  async listTools(connectionName, opts = {}, metadata = {}) {
    if (!connectionName || connectionName.trim() === '') {
      throw new Error('[McpGateway] Connection name is required in listTools');
    }
    return this._grantedPage('tools', await this._mcpRepository.listTools({ cursor: opts.cursor, connection: connectionName, domains: opts.domains }), metadata);
  }

  /** Tool rate limits and quotas (ToolLimitGuard), or null. Checked on every callTool(). */
  setToolLimits(guard) {
    this._toolLimits = guard;
    return this;
  }

  /**
   * Executes a tool call by resolving its owning connection from McpRepository.
   * Passes metadata through to the client so infrastructure adapters
   * (e.g. websocket-reverse) can resolve session-specific context at call time.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {object} [metadata={}]        - Caller identity.
   * @param {object} [metadata.origin]    - Identity of whoever originated the call chain.
   * @returns {Promise<{ content: any, isError: boolean }>}
   */
  async callTool(name, args = {}, metadata = {}, { authorized = null } = {}) {
    // Authorization in the core (AccessPolicy): every caller of callTool — the facade, the
    // Orchestrator, or a process using McpGateway directly — gets the same RBAC. Only the
    // Orchestrator, which already ran the full check before its traces, passes the proof.
    if (authorized !== PREAUTHORIZED) await this._requireToolAccess(name, metadata);
    const tool = await this._mcpRepository.getTool(name);

    if (!tool) throw new Error(`[McpGateway] Tool "${name}" not found in repository`);
    // Registry: a tool of a connection not approved, or blocked as poisoned, is never called.
    if (tool.annotations?.enabled === false && !tool.annotations?.deleted) {
      const why = tool.annotations.blocked ? `blocked by the content policy (${[].concat(tool.annotations.blocked).join(', ')})` : 'its MCP connection is not approved';
      throw Object.assign(new Error(`[McpGateway] Tool "${name}" is not available: ${why}`), { httpStatus: 403, code: 'TOOL_NOT_APPROVED' });
    }
    if (!tool.annotations?.connection) throw new Error(`[McpGateway] Tool "${name}" does not have connection annotation`);
    // Tool rate limits / quotas (toolLimits): before the arguments are even validated — a
    // refused call never reaches the MCP server.
    await this._toolLimits?.check({ tool: name, connection: tool.annotations.connection }, metadata);

    // Tool policies (toolPolicies): inject, requires, guards, idempotency, maxCalls, timeout → UNKNOWN.
    if (this._toolPolicies?.rule(name)) {
      return this._toolPolicies.run({ tool: name, args, metadata, invoke: (finalArgs) => this._validateAndInvoke(tool, name, finalArgs, metadata) });
    }
    return this._validateAndInvoke(tool, name, args, metadata);
  }

  /** Tool policies (ToolPolicyEngine), set by AiGatewayBuilder from `toolPolicies`. */
  setToolPolicies(engine) {
    this._toolPolicies = engine;
  }

  /** Cache of read-only tool results (ToolResultCache), set by AiGatewayBuilder from `toolCache`. */
  setToolCache(cache) {
    this._toolCache = cache;
  }

  /** Validates the arguments against the tool's schema and calls its MCP server. @private */
  async _validateAndInvoke(tool, name, args, metadata) {
    const validateResult = jsonSchema.validate(args, tool.inputSchema || {});
    if (!validateResult.valid) {
      const errors = validateResult.errors.map(e => `  - ${e.property}: ${e.message}`).join('\n');
      throw new Error(`Invalid arguments for tool "${name}":\n${errors}\nArguments received:\n${JSON.stringify(args)}`);
    }

    const connection = await this.getConnection(tool.annotations.connection);
    if (!connection) {
      throw new Error(`[McpGateway] Connection "${tool.annotations.connection}" not found for tool "${name}"`);
    }

    const toolName = connection.prefix ? tool.name.replace(connection.prefix, '') : tool.name;
    if (this._toolCache) {
      // Read-only tools the operator chose to cache (toolCache): same caller scope + same arguments → same result.
      return this._toolCache.wrap({ name, connection, args, metadata }, () => this._callServer(tool, connection, toolName, name, args, metadata));
    }
    return this._callServer(tool, connection, toolName, name, args, metadata);
  }

  /** Calls the tool on its MCP server; MCP transport / backend HTTP errors become UpstreamError. @private */
  async _callServer(tool, connection, toolName, name, args, metadata) {
    const client = await this._client(tool.annotations.connection, metadata);
    let result;
    try {
      result = await this._invokeTool(client, connection, toolName, args, metadata);
    } catch (err) {
      // HTTP error from the MCP server's own transport (e.g. its
      // authentication rejecting an expired propagated token → 401).
      const status = Number.isInteger(err?.status) ? err.status : (Number.isInteger(err?.code) ? err.code : null);
      if (UpstreamError.isHttpStatus(status)) {
        // A 401/403 of the MCP transport is about the caller's token only when
        // that token was the transport's credential (plain http + propagateAuth,
        // sent as the request's own Authorization header). Otherwise it rejected
        // the gateway's own static credential (connection `headers`) — refreshing
        // the caller's token would not help, so the consumer gets 502, with the
        // real status still in `upstream.status`.
        const callerTokenOnTransport = connection.transport === 'http' && !!this._callerBearerFor(connection, metadata);
        const gatewayCredentialRejected = (status === 401 || status === 403) && !callerTokenOnTransport;
        throw new UpstreamError(
          { status, source: 'mcp-server', tool: name, ...(err.wwwAuthenticate && !gatewayCredentialRejected ? { wwwAuthenticate: err.wwwAuthenticate } : {}) },
          { message: err.message, ...(gatewayCredentialRejected ? { httpStatus: 502 } : {}) }
        );
      }
      throw err;
    }

    // HTTP error the MCP server got from its own backend (MCP REST Server puts
    // it in the error result's `_meta.upstream`) — raised as an UpstreamError
    // so the gateway's consumer gets the same status. Orchestrator.callTool
    // turns it back into an error result for an agent's LLM loop.
    const upstream = result?.isError ? result?._meta?.upstream : null;
    if (upstream && UpstreamError.isHttpStatus(Number(upstream.status))) {
      const text = Array.isArray(result.content) ? result.content.find(c => c?.type === 'text')?.text : null;
      throw new UpstreamError({ ...upstream, tool: name }, { message: text?.replace(/^Error:\s*/, ''), content: result.content });
    }
    return result;
  }

  /**
   * The caller's bearer to forward on this connection, or null (connection
   * without `propagateAuth`, websocket-reverse, or no bearer on the metadata).
   * @private
   */
  _callerBearerFor(connection, metadata) {
    if (!connection?.propagateAuth || connection.transport === 'websocket-reverse') return null;
    return CallerCredentials.getBearer(metadata);
  }

  /**
   * Sends the tool call through the connection's client — transport-specific
   * argument shapes (traceparent, propagated bearer). See callTool().
   * @private
   */
  async _invokeTool(client, connection, toolName, args, metadata) {
    // In-process MCP servers (e.g. knowledge) get the caller's metadata as is:
    // no wire to smuggle it through, and they scope by the caller's Tenant.
    if (connection.transport === 'inprocess') {
      return client.callTool(toolName, args, { metadata });
    }
    // Only McpWebSocketReverseClient's callTool(name, args, metadata) treats a
    // 3rd positional arg as a metadata object (used to forward .traceparent —
    // the only transport where "the call" is
    // itself another process worth a child span). Every other client's 3rd
    // positional param means something else entirely (McpHttpClient/
    // McpHttpSseClient/McpWebSocketClient: a timeout in ms; McpStdioClient: an
    // options object) — passing metadata there unconditionally would corrupt
    // real request timeouts, so this only applies to the reverse-relay hop.
    if (connection.transport === 'websocket-reverse') {
      return client.callTool(toolName, args, metadata);
    }
    // For every other transport there's no shared sibling-metadata channel
    // across all four client implementations (two wrap the official MCP SDK,
    // which only exposes `arguments`/RequestOptions.timeout to callers) — so
    // .traceparent rides inside the tool call's own arguments under a
    // reserved key, the same smuggling technique __auth_* already uses for
    // Auth B credentials (see McpHttpClient.callToolWithAuth). The receiving
    // McpRestServer strips it back out before it ever reaches AuthResolver or
    // the backend request.
    const callArgs = metadata?.traceparent
      ? { ...args, __trace_traceparent: metadata.traceparent }
      : args;

    // propagateAuth (opt-in per connection): forward the caller's own bearer
    // token so the MCP server — and the MCP REST Server on to the backend REST
    // API — acts with the end user's identity instead of a static service
    // credential. The token only exists on metadata built by an inbound
    // adapter from the authenticated request, or forwarded by a trusted agent
    // server acting for that user (non-enumerable, see CallerCredentials).
    const bearer = this._callerBearerFor(connection, metadata);
    if (bearer) {
      // `_meta.authorization` on the MCP request itself — the same channel the
      // error comes back on (`_meta.upstream`, see callTool()) and the only
      // per-call one every transport has: httpsse/websocket/stdio share one
      // connection across callers, so a per-call header isn't possible there.
      // MCP REST Server's AuthResolver uses it for the backend REST API call.
      const meta = { authorization: `Bearer ${bearer}` };
      if (connection.transport === 'http') {
        // Plain HTTP also gets it as the request's own `Authorization` header,
        // so an MCP server that authenticates its callers sees the user.
        return client.callTool(toolName, callArgs, undefined, { headers: { Authorization: `Bearer ${bearer}` }, meta });
      }
      if (connection.transport === 'stdio') {
        return client.callTool(toolName, callArgs, { meta });
      }
      return client.callTool(toolName, callArgs, undefined, { meta });
    }
    return client.callTool(toolName, callArgs);
  }

  /**
   * Returns a single tool schema by name from McpRepository.
   *
   * @param {string} name
   * @returns {Promise<object|null>}
   */
  async getTool(name, metadata = {}) {
    return this._mcpRepository.getTool(name);
  }

  /**
   * Offset-based search over tools for admin/UI use.
   *
   * @param {object} [opts]
   * @param {string[]} [opts.domains] - Resolved by AiGateway.mcpSearchTools()
   *   from the caller's Tenant (see TenantDomainResolver), flows through as-is.
   * @returns {Promise<{ tools: object[], total: number, limit: number, offset: number }>}
   */
  async searchTools(opts = {}, metadata = {}) {
    // A strict caller only sees what it may call.
    if (this.isStrict(metadata)) opts = { ...opts, names: await this.listCallableToolNames({ domains: opts.domains }, metadata) };
    const result = await this._mcpRepository.searchTools(opts);
    return { tools: result.items, total: result.total, limit: result.limit, offset: result.offset };
  }

  /**
   * Names of every tool the caller may call (AccessPolicy.filterTools), sorted. Only names are read.
   * Like callTool, fails closed: no access policy configured → none.
   *
   * @returns {Promise<string[]>}
   */
  async listCallableToolNames(opts = {}, metadata = {}) {
    if (!this._accessPolicy && this._accessPolicy !== false) return [];
    const names = await this._mcpRepository.listToolNames(opts);
    if (this._accessPolicy === false) return names;
    const connections = await this.toolConnections(await this._accessPolicy.grantedConnections?.(metadata) ?? [], opts);
    return (await this._accessPolicy.filterTools(names.map(name => ({ name, annotations: { connection: connections.get(name) } })), metadata)).map(t => t.name);
  }

  /**
   * The tools of the connections that some grants (names and patterns) cover. Only names are read.
   * @param {string[]} granted
   * @returns {Promise<Map<string, string>>} tool → connection
   */
  async toolConnections(granted, { domains } = {}) {
    const tools = new Map();
    if (!granted.length || !this._accessPolicy) return tools;
    const connections = (await this.listConnectionNames()).filter(name => this._accessPolicy.matchesGrant(name, granted));
    await Promise.all(connections.map(async connection => {
      for (const name of await this._mcpRepository.listToolNames({ connection, domains })) tools.set(name, connection);
    }));
    return tools;
  }

  /** Names of every tool in use, whoever may call it, sorted. Only names are read. */
  async listToolNames(opts = {}, metadata = {}) {
    return this._mcpRepository.listToolNames(opts);
  }

  /** The stored tools with those names, sorted by name. With view 'simple', without their schemas. */
  async getTools(names, metadata = {}, { view } = {}) {
    return this._mcpRepository.getTools(names, { view });
  }

  /**
   * Persists a tool document into McpRepository.
   *
   * @param {object} tool
   * @returns {Promise<object>}
   */
  async saveTool(tool, metadata = {}) {
    return this._mcpRepository.saveTool({ ...tool, updatedAt: BlzDatetimes.now() });
  }

  // ─── 6. Resources ─────────────────────────────────────────────────────────

  /**
   * Lists the resources from McpRepository (stored/cached list).
   *
   * @param {string} connectionName
   * @param {object} [opts]
   * @returns {Promise<{ resources: object[], nextCursor: string|null }>}
   */
  async listResources(connectionName, opts = {}, metadata = {}) {
    if (!connectionName || connectionName.trim() === '') {
      throw new Error('[McpGateway] Connection name is required in listResources');
    }
    return this._grantedPage('resources', await this._mcpRepository.listResources({ cursor: opts.cursor, connection: connectionName, domains: opts.domains }), metadata);
  }

  /**
   * Reads a resource by URI.
   *
   * @param {string} uri
   * @param {object} [metadata={}]
   * @returns {Promise<object>}
   */
  async readResource(uri, metadata = {}) {
    if (this._accessPolicy) await this._accessPolicy.requireResource?.(uri, metadata);
    const doc = await this._mcpRepository.getResource(uri);
    if (!doc) throw new Error(`[McpGateway] Resource "${uri}" not found in repository`);
    if (!doc.annotations?.connection) throw new Error(`[McpGateway] Resource "${uri}" does not have connection annotation`);
    return (await this._client(doc.annotations.connection, metadata)).readResource(uri);
  }

  /**
   * Lists resource templates available on a connection.
   *
   * @param {string} connection
   * @param {object} [opts]
   * @returns {Promise<object>}
   */
  async listResourceTemplates(connection, opts, metadata = {}) {
    return (await this._client(connection)).listResourceTemplates(opts);
  }

  /**
   * Subscribes to resource change notifications.
   *
   * @param {string} connection
   * @param {string} uri
   * @returns {Promise<object>}
   */
  async subscribeResource(connection, uri, metadata = {}) {
    return (await this._client(connection)).subscribeResource(uri);
  }

  /**
   * Cancels an active resource subscription.
   *
   * @param {string} connection
   * @param {string} uri
   * @returns {Promise<object>}
   */
  async unsubscribeResource(connection, uri, metadata = {}) {
    return (await this._client(connection)).unsubscribeResource(uri);
  }

  /**
   * Offset-based search over resources for admin/UI use.
   *
   * @param {object} [opts]
   * @returns {Promise<{ resources: object[], total: number, limit: number, offset: number }>}
   */
  async searchResources(opts = {}, metadata = {}) {
    const search = o => this._mcpRepository.searchResources(o);
    const result = this.isStrict(metadata) ? await this._searchGranted('resources', search, opts, metadata) : await search(opts);
    return { resources: result.items, total: result.total, limit: result.limit, offset: result.offset };
  }

  /**
   * Persists a resource document into McpRepository.
   *
   * @param {object} resource
   * @returns {Promise<object>}
   */
  async saveResource(resource, metadata = {}) {
    return this._mcpRepository.saveResource({ ...resource, updatedAt: BlzDatetimes.now() });
  }

  // ─── 7. Prompts ───────────────────────────────────────────────────────────

  /**
   * Lists the prompts from McpRepository (stored/cached list).
   *
   * @param {string} connectionName
   * @param {object} [opts]
   * @returns {Promise<{ prompts: object[], nextCursor: string|null }>}
   */
  async listPrompts(connectionName, opts = {}, metadata = {}) {
    if (!connectionName || connectionName.trim() === '') {
      throw new Error('[McpGateway] Connection name is required in listPrompts');
    }
    return this._grantedPage('prompts', await this._mcpRepository.listPrompts({ cursor: opts.cursor, connection: connectionName, domains: opts.domains }), metadata);
  }

  /**
   * Returns a rendered prompt by name with the given arguments.
   *
   * @param {string} promptName
   * @param {object} [args={}]
   * @returns {Promise<object>}
   */
  async getPrompt(promptName, args = {}, metadata = {}) {
    if (this._accessPolicy) await this._accessPolicy.requirePrompt?.(promptName, metadata);
    const doc = await this._mcpRepository.getPrompt(promptName);
    if (!doc) throw new Error(`[McpGateway] Prompt "${promptName}" not found in repository`);
    const connectionName = doc.annotations?.connection;
    if (!connectionName) throw new Error(`[McpGateway] Prompt "${promptName}" does not have connection annotation`);
    const connection = await this.getConnection(connectionName);
    if (!connection) throw new Error(`[McpGateway] Connection "${connectionName}" not found for prompt "${promptName}"`);
    // The prefix is the gateway's own: the server only knows the prompt by its original name.
    const serverName = connection.prefix && promptName.startsWith(connection.prefix) ? promptName.slice(connection.prefix.length) : promptName;
    const client = await this._client(connectionName, metadata);
    try {
      return await client.getPrompt(serverName, args);
    } catch (err) {
      // JSON-RPC "invalid params", e.g. a required argument is missing: the caller's mistake, not a 500.
      if (err?.code === -32602) throw Object.assign(new Error(err.message), { httpStatus: 400, code: 'INVALID_PROMPT_ARGUMENTS' });
      throw err;
    }
  }

  /**
   * Offset-based search over prompts for admin/UI use.
   *
   * @param {object} [opts]
   * @returns {Promise<{ prompts: object[], total: number, limit: number, offset: number }>}
   */
  async searchPrompts(opts = {}, metadata = {}) {
    const search = o => this._mcpRepository.searchPrompts(o);
    const result = this.isStrict(metadata) ? await this._searchGranted('prompts', search, opts, metadata) : await search(opts);
    return { prompts: result.items, total: result.total, limit: result.limit, offset: result.offset };
  }

  /**
   * Persists a prompt document into McpRepository.
   *
   * @param {object} prompt
   * @returns {Promise<object>}
   */
  async savePrompt(prompt, metadata = {}) {
    return this._mcpRepository.savePrompt({ ...prompt, updatedAt: BlzDatetimes.now() });
  }

  // ─── 8. Notifications ─────────────────────────────────────────────────────

  /**
   * Registers a listener for a server-sent notification method on a connection.
   *
   * @param {string}   connection
   * @param {string}   method
   * @param {Function} fn
   * @returns {Promise<Function>} Unsubscribe function.
   */
  async on(connection, method, fn, metadata = {}) {
    const c = await this._client(connection);
    return c.on?.(method, fn) ?? (() => { });
  }

  // ─── 9. Misc MCP ──────────────────────────────────────────────────────────

  async ping(connection, metadata = {}) {
    return (await this._client(connection)).ping();
  }

  async getStatus(connection, metadata = {}) {
    return (await this._client(connection)).getStatus();
  }

  async setLogLevel(connection, level, metadata = {}) {
    return (await this._client(connection)).setLogLevel(level);
  }

  async complete(connection, ref, argument, metadata = {}) {
    return (await this._client(connection)).complete(ref, argument);
  }

  // ─── 10. Authentication ──────────────────────────────────────────────────

  /**
   * Validates the incoming request headers against the configured AuthenticationService.
   *
   * @param {object} headers
   * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
   */
  async authenticate(headers) {
    if (!this._authenticationService) return { valid: true };
    return this._authenticationService.authenticate(headers);
  }

  // ─── 11. Internal helpers ─────────────────────────────────────────────────

  async _client(connectionName, metadata = {}) {
    return this._connectionService.getClient(connectionName, metadata);
  }

  /**
   * Fetches tools, resources, and/or prompts from an MCP server and persists
   * them in McpRepository. Called by addConnection, updateConnection, and refreshConnection.
   *
   * Never throws because of the server: what could not be imported comes back in `failed`,
   * so whoever saved the connection sees why it has no tools.
   *
   * @param {object} connection
   * @returns {Promise<{ connection: string, registered: { tools?: number, resources?: number, prompts?: number }, failed: Array<{ capability: string, message: string }> }>}
   */
  async _register(connection, metadata = {}) {
    const connectionName = connection.name;
    const result = { connection: connectionName, registered: {}, failed: [] };
    const fail = (capability, err) => result.failed.push({ capability, message: McpGateway._errorText(err) });

    let client;
    try {
      client = await this._connectionService.getClient(connectionName, metadata);
    } catch (err) {
      log.warn(`Skipping register for "${connectionName}": ${err.message}`);
      fail('connect', err);
      return result;
    }

    if (connection.implements?.includes('tools')) {
      try {
        const tools = [];
        let nextCursor = null;
        do {
          const result = await client.listTools({ cursor: nextCursor });
          tools.push(...result.tools);
          nextCursor = result.nextCursor;
        } while (nextCursor);

        // Every stored tool of the connection in one query (disabled and deleted included):
        // searchTools() pages at 20, so a server with more tools used to be compared against
        // only its first 20 and every other tool cost one getTool() round trip at boot.
        // `previousTools` keeps searchTools()' view (not deleted); `storedByName` replaces the
        // one-by-one getTool() lookup. Repositories without listToolsByConnection() keep the
        // previous path.
        let previousTools;
        let storedByName = null;
        if (typeof this._mcpRepository.listToolsByConnection === 'function') {
          const stored = await this._mcpRepository.listToolsByConnection(connectionName);
          storedByName = new Map(stored.map(t => [t.name, t]));
          previousTools = { items: stored.filter(t => !t.annotations?.deleted) };
        } else {
          previousTools = await this._mcpRepository.searchTools({ connection: connectionName });
        }
        const approved = (connection.status ?? 'approved') === 'approved';

        const cleanTools = [];
        for (const tool of tools) {
          const cleanTool = this.removeDollarKeys(tool);
          cleanTool.annotations = cleanTool.annotations || {};
          cleanTool.annotations.connection = connectionName;
          cleanTool.annotations.enabled = approved;
          if (connection.domain) cleanTool.annotations.domain = connection.domain;
          if (connection.prefix) {
            cleanTool.name = `${connection.prefix}${cleanTool.name}`;
          }
          const existing = previousTools.items.find(p => p.name === cleanTool.name);
          if (existing) {
            cleanTool.annotations.deleted = existing.annotations?.deleted ?? false;
          }
          cleanTools.push(cleanTool);
        }

        // Registry: schema history, tool poisoning, re-approval.
        const changes = [];
        for (const cleanTool of cleanTools) {
          const hash = McpGateway.schemaHash(cleanTool);
          let before = previousTools.items.find(p => p.name === cleanTool.name) ?? null;
          if (!before && storedByName) before = storedByName.get(cleanTool.name) ?? null;
          // Not stored under this connection (or no listToolsByConnection): look it up by name.
          if (!before) { try { before = (await this._mcpRepository.getTool(cleanTool.name)) ?? null; } catch { before = null; } }
          const history = before?.annotations?.schemaHistory ?? [];
          cleanTool.annotations.schemaHash = hash;
          cleanTool.annotations.schemaHistory = history;
          if (before?.annotations?.schemaHash && before.annotations.schemaHash !== hash) {
            cleanTool.annotations.schemaHistory = [{ hash: before.annotations.schemaHash, description: before.description ?? null, inputSchema: before.inputSchema ?? null, replacedAt: new Date().toISOString() }, ...history].slice(0, 5);
            cleanTool.annotations.schemaChangedAt = new Date().toISOString();
            changes.push({ tool: cleanTool.name, diff: McpGateway.schemaDiff(before, cleanTool) });
          } else if (before?.annotations?.schemaChangedAt) {
            cleanTool.annotations.schemaChangedAt = before.annotations.schemaChangedAt;
          }
        }
        let needsApproval = Boolean(changes.length && connection.requireReapproval);
        if (this._inspector) {
          const verdict = await this._inspector(cleanTools, connection);
          for (const cleanTool of cleanTools) {
            const blocked = verdict?.blocked?.get(cleanTool.name);
            const flagged = verdict?.flagged?.get(cleanTool.name);
            if (blocked) { cleanTool.annotations.blocked = blocked; cleanTool.annotations.enabled = false; }
            if (flagged) { cleanTool.annotations.flagged = flagged; if (this._flaggedNeedsApproval) needsApproval = true; }
          }
        }
        if (needsApproval && approved) {
          for (const t of cleanTools) t.annotations.enabled = false;
          await this._connectionService.updateConnection({ ...connection, status: 'pending' });
          client = await this._connectionService.getClient(connectionName, metadata); // the update closed the previous one
          log.warn(`MCP connection "${connectionName}" back to pending: ${changes.length ? 'tool schemas changed' : 'flagged tools'} — approve it again`);
        }

        const currentToolNames = new Set(cleanTools.map(t => t.name));
        const deletedTools = previousTools.items
          .filter(p => !currentToolNames.has(p.name))
          .map(p => ({ ...p, annotations: { ...p.annotations, deleted: true } }));

        // Only what changed is written: a server with hundreds of tools rarely changes any.
        const storedNow = new Map((storedByName ? [...storedByName.values()] : previousTools.items).map(t => [t.name, t]));
        const changedTools = cleanTools.filter(t => !McpGateway._sameTool(storedNow.get(t.name), t));
        if (changedTools.length || deletedTools.length) await this._mcpRepository.saveTools([...changedTools, ...deletedTools]);
        result.registered.tools = cleanTools.length;
        for (const change of changes) {
          log.warn(`MCP tool "${change.tool}" of "${connectionName}" changed its description/schema`, { diff: change.diff });
          try { this._onToolChanged?.({ connection: connectionName, ...change }); } catch { /* never breaks registration */ }
        }
      } catch (e) {
        // Expected at boot for `websocket-reverse` connections — the gateway registers
        // every configured MCP connection on startup, before any client has opened its
        // `/sessions` websocket. Tool registration simply retries later, either via
        // refreshConnection() once a client connects or on
        // the next addConnection/updateConnection call — no action needed, and no stack
        // trace worth alarming over.
        if (e.message?.includes('No active session')) {
          log.warn(`Deferred tool registration for "${connectionName}" — no client session connected yet (expected for websocket-reverse at boot; call refreshConnection() once one connects).`);
        } else {
          log.warn(`Failed to register tools for connection "${connectionName}": ${e.message}`, { err: e, connection: connectionName });
          fail('tools', e);
        }
      }
    }

    if (connection.implements?.includes('resources')) {
      try {
        const resources = [];
        let nextCursor = null;
        do {
          const result = await client.listResources({ cursor: nextCursor });
          resources.push(...result.resources);
          nextCursor = result.nextCursor;
        } while (nextCursor);

        const previousResources = await this._mcpRepository.searchResources({ connection: connectionName });

        const cleanResources = [];
        for (const resource of resources) {
          const cleanResource = this.removeDollarKeys(resource);
          cleanResource.annotations = cleanResource.annotations || {};
          cleanResource.annotations.connection = connectionName;
          cleanResource.annotations.enabled = true;
          if (connection.domain) cleanResource.annotations.domain = connection.domain;
          if (connection.prefix) {
            cleanResource.name = `${connection.prefix}${cleanResource.name}`;
          }
          const existing = previousResources.items.find(p => p.name === cleanResource.name);
          if (existing) {
            cleanResource.annotations.deleted = existing.annotations?.deleted ?? false;
          }
          cleanResources.push(cleanResource);
        }
        const currentResourceNames = new Set(cleanResources.map(r => r.name));
        const deletedResources = previousResources.items
          .filter(p => !currentResourceNames.has(p.name))
          .map(p => ({ ...p, annotations: { ...p.annotations, deleted: true } }));

        await this._mcpRepository.saveResources([...cleanResources, ...deletedResources]);
        result.registered.resources = cleanResources.length;
      } catch (e) {
        log.warn(`Failed to register resources for connection "${connectionName}": ${e.message}`, { err: e, connection: connectionName });
        if (!McpGateway._isUnsupported(e)) fail('resources', e);
      }
    }

    if (connection.implements?.includes('prompts')) {
      try {
        const prompts = [];
        let nextCursor = null;
        do {
          const result = await client.listPrompts({ cursor: nextCursor });
          prompts.push(...result.prompts);
          nextCursor = result.nextCursor;
        } while (nextCursor);

        const previousPrompts = await this._mcpRepository.searchPrompts({ connection: connectionName });

        const cleanPrompts = [];
        for (const prompt of prompts) {
          const cleanPrompt = this.removeDollarKeys(prompt);
          cleanPrompt.annotations = cleanPrompt.annotations || {};
          cleanPrompt.annotations.connection = connectionName;
          cleanPrompt.annotations.enabled = true;
          if (connection.domain) cleanPrompt.annotations.domain = connection.domain;
          if (connection.prefix) {
            cleanPrompt.name = `${connection.prefix}${cleanPrompt.name}`;
          }
          const existing = previousPrompts.items.find(p => p.name === cleanPrompt.name);
          if (existing) {
            cleanPrompt.annotations.deleted = existing.annotations?.deleted ?? false;
          }
          cleanPrompts.push(cleanPrompt);
        }

        const currentPromptNames = new Set(cleanPrompts.map(p => p.name));
        const deletedPrompts = previousPrompts.items
          .filter(p => !currentPromptNames.has(p.name))
          .map(p => ({ ...p, annotations: { ...p.annotations, deleted: true } }));

        await this._mcpRepository.savePrompts([...cleanPrompts, ...deletedPrompts]);
        result.registered.prompts = cleanPrompts.length;
      } catch (e) {
        log.warn(`Failed to register prompts for connection "${connectionName}": ${e.message}`, { err: e, connection: connectionName });
        if (!McpGateway._isUnsupported(e)) fail('prompts', e);
      }
    }
    return result;
  }

  /** The server does not implement that capability (JSON-RPC "method not found"): nothing to fix. */
  static _isUnsupported(err) {
    return err?.code === -32601;
  }

  /** Message for whoever configures the connection; "fetch failed" alone hides the reason (ENOTFOUND, ECONNREFUSED…). */
  static _errorText(err) {
    const cause = err?.cause?.code ?? err?.cause?.message;
    return cause ? `${err.message} (${cause})` : (err?.message ?? String(err));
  }

  /**
   * Recursively removes keys starting with '$' from an object or array.
   *
   * @param {*} obj
   * @returns {*}
   */
  removeDollarKeys(obj) {
    if (Array.isArray(obj)) {
      return obj.map(this.removeDollarKeys.bind(this));
    } else if (obj && typeof obj === 'object') {
      return Object.fromEntries(
        Object.entries(obj)
          .filter(([key]) => !key.startsWith('$'))
          .map(([key, value]) => [key, this.removeDollarKeys(value)])
      );
    }
    return obj;
  }
};