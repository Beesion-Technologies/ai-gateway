// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const { Client }           = require('@modelcontextprotocol/sdk/client/index.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
const { ListResourcesResultSchema, ListResourceTemplatesResultSchema, ListPromptsResultSchema } = require('@modelcontextprotocol/sdk/types.js');
const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');
const mcpEndpoint = require('../../../../shared/McpEndpoint.js');

// Servers on @beesion/ai up to 1.5.4 end these lists with `nextCursor: null`, which the SDK rejects.
const lenient = (schema) => schema.extend({ nextCursor: schema.shape.nextCursor.nullable() });
const LIST_SCHEMAS = {
  'resources/list':           lenient(ListResourcesResultSchema),
  'resources/templates/list': lenient(ListResourceTemplatesResultSchema),
  'prompts/list':             lenient(ListPromptsResultSchema),
};

/**
 * McpHttpSseClient — MCP client over HTTP + Server-Sent Events (SSE).
 *
 * Maintains a persistent SSE connection to receive server-pushed messages
 * while sending requests via POST. Suitable for servers that keep state
 * per connection (e.g. subscriptions, streaming tool results).
 *
 * Auth A (protecting the MCP server):
 *   Pass credentials in the `headers` constructor option — they are sent
 *   on both the SSE handshake and every POST request:
 *     { Authorization: 'Bearer xxx' }
 *     { Authorization: 'Basic ...' }
 *     { 'X-Api-Key': 'xxx' }
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied both to the connect handshake and to individual tool calls.
 *   Per-call overrides are supported in callTool() and callToolWithAuth().
 */
module.exports = class McpHttpSseClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                      - Server URL, with or without the final /mcp
   * @param {string} [opts.pathPrefix='']          - Optional path prefix before /mcp
   * @param {object} [opts.headers={}]             - Auth A headers (SSE handshake + POST requests)
   * @param {number} [opts.timeout=120000]         - Connect + default tool-call timeout in ms
   * @param {string} [opts.clientName='mcp-client']
   * @param {string} [opts.clientVersion='1.0.0']
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000, clientName = 'mcp-client', clientVersion = '1.0.0' }) {
    this._url           = mcpEndpoint(url, pathPrefix);
    this._headers       = headers;
    this._timeout       = timeout;
    this._clientName    = clientName;
    this._clientVersion = clientVersion;
    this._client        = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._client) return;
    this._connecting ??= this._doConnect().finally(() => { this._connecting = null; });
    await this._connecting;
  }

  async _doConnect() {
    const transport = new SSEClientTransport(
      new URL(this._url),
      { requestInit: { headers: this._headers } }
    );
    const client = new Client(
      { name: this._clientName, version: this._clientVersion },
      { capabilities: {}, timeout: this._timeout }
    );

    let timer;
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP connect timeout (${this._timeout}ms): ${this._url}`)), this._timeout);
        })
      ]);
    } catch (err) {
      await client.close().catch(() => { }); // otherwise the event stream stays open, retrying
      throw err;
    } finally {
      clearTimeout(timer);
    }
    // Only a client that is ready is shared, and one whose channel closed is forgotten.
    client.onclose = () => { if (this._client === client) this._client = null; };
    this._client = client;
  }

  async close() {
    const client = this._client;
    this._client = null;
    await client?.close().catch(() => { });
  }

  get isConnected() { return this._client !== null; }

  // ─── Standard MCP methods ──────────────────────────────────────────────────
  //
  // Each call is retried up to twice (3 attempts total) on a dropped SSE
  // connection or a raw network error, reconnecting before each retry —
  // see _withRetry(). Application-level MCP errors are not retried.

  async ping()                             { return this._withRetry(() => this._client.ping()); }
  async listTools(params = {})             { return this._withRetry(() => this._client.listTools(this._clean(params))); }
  async listResources(params = {})         { return this._withRetry(() => this._list('resources/list', params)); }
  async listResourceTemplates(params = {}) { return this._withRetry(() => this._list('resources/templates/list', params)); }
  async readResource(uri)                  { return this._withRetry(() => this._client.readResource({ uri })); }
  async subscribeResource(uri)             { return this._withRetry(() => this._client.subscribeResource({ uri })); }
  async unsubscribeResource(uri)           { return this._withRetry(() => this._client.unsubscribeResource({ uri })); }
  async listPrompts(params = {})           { return this._withRetry(() => this._list('prompts/list', params)); }
  async getPrompt(name, args = {})         { return this._withRetry(() => this._client.getPrompt({ name, arguments: this._clean(args) })); }
  async setLoggingLevel(level)             { return this._withRetry(() => this._client.setLoggingLevel({ level })); }
  async complete(ref, argument)            { return this._withRetry(() => this._client.complete({ ref, argument: this._clean(argument) })); }

  /**
   * Calls a tool by name with the given arguments.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {number} [timeout]  - Override instance timeout for this call only
   * @param {object} [options]
   * @param {object} [options.meta] - MCP request `_meta` for this call (e.g. the
   *                                  caller's own `authorization`, see McpGateway).
   */
  async callTool(name, args = {}, timeout, { meta } = {}) {
    return this._withRetry(() => this._client.callTool(
      { name, arguments: this._clean(args), ...(meta ? { _meta: meta } : {}) },
      undefined,
      { timeout: timeout ?? this._timeout }
    ), isUndeliveredError); // it may have been done: repeated only when it never arrived
  }

  /**
   * Calls a tool injecting credentials as __auth_* arguments.
   * These are resolved server-side with highest priority.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {object} [auth={}]
   * @param {number} [timeout]
   *
   * Bearer:  { token: 'xxx' }
   * Basic:   { username: 'u', password: 'p' }
   * API Key: { apikey_header: 'X-Api-Key', apikey_value: 'xxx' }
   */
  async callToolWithAuth(name, args = {}, auth = {}, timeout) {
    return this._withRetry(() => this._client.callTool(
      { name, arguments: this._clean({ ...args, ...this._buildAuthArgs(auth) }) },
      undefined,
      { timeout: timeout ?? this._timeout }
    ), isUndeliveredError); // it may have been done: repeated only when it never arrived
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  _list(method, params) {
    return this._client.request({ method, params: this._clean(params) }, LIST_SCHEMAS[method]);
  }

  async _withRetry(fn, isRetryable = McpHttpSseClient._isTransient) {
    let used;
    try {
      return await withRetry(async () => { await this.connect(); used = this._client; return fn(); },
        { retries: 2, isRetryable, beforeRetry: (err) => this._reconnect(used, err) });
    } catch (err) {
      throw McpHttpSseClient._withHttpStatus(err);
    }
  }

  /** A server that forgot the session may also answer 404. */
  static _isTransient(err) {
    return isTransientError(err) || /session not found/i.test(err?.message || '');
  }

  /**
   * The MCP SDK reports an HTTP rejection of the SSE POST only in the message
   * ("Error POSTing to endpoint (HTTP 401): …"), and of the SSE GET as
   * SseError.code — copied onto `err.status` so the gateway can answer its
   * consumer with the same status (McpGateway.callTool → UpstreamError).
   */
  static _withHttpStatus(err) {
    if (!err || Number.isInteger(err.status)) return err;
    const fromMessage = /\(HTTP (\d{3})\)/.exec(err.message || '');
    const status = fromMessage ? Number(fromMessage[1])
      : (err.name === 'SseError' && Number.isInteger(err.code) && err.code >= 400 && err.code <= 599 ? err.code : null);
    if (status) err.status = status;
    return err;
  }

  /** Drops the client that failed, unless another call already did, or the failure was an HTTP 5xx of one request. */
  async _reconnect(used, err) {
    if (this._client && this._client === used && !/HTTP 5\d\d/.test(err?.message || '')) await this.close();
  }

  _buildAuthArgs(auth = {}) {
    const out = {};
    if (auth.token)                              out.__auth_token         = auth.token;
    if (auth.username)                           out.__auth_username      = auth.username;
    if (auth.password)                           out.__auth_password      = auth.password;
    if (auth.apikey_header && auth.apikey_value) {
      out.__auth_apikey_header = auth.apikey_header;
      out.__auth_apikey_value  = auth.apikey_value;
    }
    return out;
  }

  _clean(params = {}) {
    return Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
    );
  }
};