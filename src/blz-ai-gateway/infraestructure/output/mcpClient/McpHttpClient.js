// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');
const mcpEndpoint = require('../../../../shared/McpEndpoint.js');

/**
 * McpHttpClient — MCP client over plain HTTP/REST (JSON-RPC via POST).
 *
 * Each MCP call is an independent POST request to the server endpoint.
 * No persistent connection is maintained — the server must support
 * stateless HTTP transport (MCP "Streamable HTTP" spec).
 *
 * Auth A (protecting the MCP server):
 *   Pass credentials in the `headers` constructor option — they are sent
 *   with every request:
 *     { Authorization: 'Bearer xxx' }
 *     { Authorization: 'Basic ...' }
 *     { 'X-Api-Key': 'xxx' }
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied to every individual request via AbortController.
 */
module.exports = class McpHttpClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                      - Server URL, with or without the final /mcp
   * @param {string} [opts.pathPrefix='']          - Optional path prefix before /mcp
   * @param {object} [opts.headers={}]             - Auth A headers sent with every request
   * @param {number} [opts.timeout=120000]         - Request timeout in ms
   * @param {string} [opts.clientName='mcp-client']
   * @param {string} [opts.clientVersion='1.0.0']
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000, clientName = 'mcp-client', clientVersion = '1.0.0' }) {
    this._url           = mcpEndpoint(url, pathPrefix);
    this._headers       = { 'Content-Type': 'application/json', ...headers };
    this._timeout       = timeout;
    this._clientName    = clientName;
    this._clientVersion = clientVersion;
    this._requestId     = 0;
    this._initialized   = false;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Performs the MCP initialize handshake.
   * Must be called before any other method.
   */
  async connect() {
    if (this._initialized) return;

    await this._rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities:    {},
      clientInfo:      { name: this._clientName, version: this._clientVersion }
    });

    // Send initialized notification (fire-and-forget, no response expected)
    await this._notify('notifications/initialized', {});

    this._initialized = true;
  }

  async close() {
    this._initialized = false;
  }

  get isConnected() { return this._initialized; }

  // ─── Standard MCP methods ──────────────────────────────────────────────────

  async ping()                                     { return this._rpc('ping', {}); }
  async listTools(params = {})                     { return this._rpc('tools/list', this._clean(params)); }
  async listResources(params = {})                 { return this._rpc('resources/list', this._clean(params)); }
  async listResourceTemplates(params = {})         { return this._rpc('resources/templates/list', this._clean(params)); }
  async readResource(uri)                          { return this._rpc('resources/read', { uri }); }
  async subscribeResource(uri)                     { return this._rpc('resources/subscribe', { uri }); }
  async unsubscribeResource(uri)                   { return this._rpc('resources/unsubscribe', { uri }); }
  async listPrompts(params = {})                   { return this._rpc('prompts/list', this._clean(params)); }
  async getPrompt(name, args = {})                 { return this._rpc('prompts/get', { name, arguments: this._clean(args) }); }
  async setLoggingLevel(level)                     { return this._rpc('logging/setLevel', { level }); }
  async complete(ref, argument)                    { return this._rpc('completion/complete', { ref, argument: this._clean(argument) }); }

  /**
   * Calls a tool by name with the given arguments.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {number} [timeout]  - Override instance timeout for this call only
   * @param {object} [options]
   * @param {object} [options.headers] - Extra HTTP headers for this call only, merged
   *                                     over the constructor `headers` (later wins).
   * @param {object} [options.meta]    - MCP request `_meta` for this call (e.g.
   *                                     `{ authorization: 'Bearer …' }`, the caller's own
   *                                     token on a connection with `propagateAuth: true`).
   */
  async callTool(name, args = {}, timeout, { headers, meta } = {}) {
    return this._rpc('tools/call', { name, arguments: this._clean(args), ...(meta ? { _meta: meta } : {}) }, timeout, headers);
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
    return this._rpc('tools/call', { name, arguments: this._clean({ ...args, ...this._buildAuthArgs(auth) }) }, timeout);
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  // Retries up to twice (3 attempts total) on network errors/5xx — e.g. the
  // target MCP server restarting mid-request. 4xx and JSON-RPC application
  // errors are not retried. A tool call only when it never reached the server: it may have been done.
  async _rpc(method, params, timeout, extraHeaders) {
    return withRetry(() => this._rpcOnce(method, params, timeout, extraHeaders), { retries: 2, isRetryable: method === 'tools/call' ? isUndeliveredError : isTransientError });
  }

  async _rpcOnce(method, params, timeout, extraHeaders) {
    const id  = ++this._requestId;
    const ms  = timeout ?? this._timeout;
    const ac  = new AbortController();
    const tid = setTimeout(() => ac.abort(), ms); // until the whole answer is read, not just its headers

    try {
      const res = await fetch(this._url, {
        method:  'POST',
        headers: extraHeaders ? this._mergeHeaders(this._headers, extraHeaders) : this._headers,
        body:    JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal:  ac.signal
      });

      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {}); // frees the connection
        const err = new Error(`MCP HTTP error ${res.status} ${res.statusText}: ${method}`);
        err.status = res.status;
        // Passed on to the gateway's consumer on a 401 (see UpstreamError).
        const wwwAuthenticate = res.headers?.get?.('www-authenticate');
        if (wwwAuthenticate) err.wwwAuthenticate = wwwAuthenticate;
        throw err;
      }

      const body = await res.json();

      if (body?.error) {
        const err  = new Error(body.error.message || 'RPC error');
        err.code   = body.error.code;
        err.method = method;
        throw err;
      }

      return body?.result;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`MCP request timeout (${ms}ms): ${method}`);
      throw err;
    } finally {
      clearTimeout(tid);
    }
  }

  /** Fire-and-forget notification — server returns no response */
  async _notify(method, params) {
    const ac  = new AbortController();
    const tid = setTimeout(() => ac.abort(), this._timeout);
    try {
      await fetch(this._url, {
        method:  'POST',
        headers: this._headers,
        body:    JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal:  ac.signal
      });
    } catch (_) {
      // Notifications are best-effort; ignore errors
    } finally {
      clearTimeout(tid);
    }
  }

  /**
   * Merges headers case-insensitively — an `authorization` in `extra` replaces an
   * `Authorization` in `base` instead of both being sent.
   */
  _mergeHeaders(base, extra) {
    const out = { ...base };
    for (const [k, v] of Object.entries(extra)) {
      for (const existing of Object.keys(out)) {
        if (existing.toLowerCase() === k.toLowerCase()) delete out[existing];
      }
      out[k] = v;
    }
    return out;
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