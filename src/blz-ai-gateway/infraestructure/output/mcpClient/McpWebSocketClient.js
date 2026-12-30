// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const WebSocket = require('ws');
const keepWsAlive = require('../../../../shared/WsKeepAlive.js');
const mcpEndpoint = require('../../../../shared/McpEndpoint.js');

/**
 * McpWebSocketClient — MCP client over WebSocket (JSON-RPC 2.0).
 *
 * Auth A (protecting the MCP server):
 *   Pass credentials in the `headers` constructor option — they are sent
 *   during the WebSocket upgrade handshake:
 *     { Authorization: 'Bearer xxx' }
 *     { Authorization: 'Basic ...' }
 *     { 'X-Api-Key': 'xxx' }
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied both to the connect handshake and to individual RPC calls.
 *   Per-call overrides are supported in callTool() and callToolWithAuth().
 *
 * Disconnect detection:
 *   When the server closes the connection unexpectedly, all pending calls
 *   reject immediately with a clear error. Consumers can detect this by
 *   catching that error or by checking isConnected after a failure.
 */
module.exports = class McpWebSocketClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                      - Base server URL (ws:// or wss://)
   * @param {string} [opts.pathPrefix='']          - Optional path prefix before /mcp
   * @param {object} [opts.headers={}]             - Auth A headers sent during WS upgrade
   * @param {number} [opts.timeout=120000]         - Connect + default RPC timeout in ms
   * @param {string} [opts.clientName='mcp-client']
   * @param {string} [opts.clientVersion='1.0.0']
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000, clientName = 'mcp-client', clientVersion = '1.0.0' }) {
    this._url           = mcpEndpoint(url, pathPrefix);
    this._headers       = headers;
    this._timeout       = timeout;
    this._clientName    = clientName;
    this._clientVersion = clientVersion;
    this._ws            = null;
    this._pending       = new Map();   // id → { resolve, reject, timer }
    this._requestId     = 0;
    this._connecting    = null;        // in-flight connect promise (concurrency guard)
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._ws) return;

    // Concurrency guard: if a connect() is already in flight, wait for it
    if (this._connecting) return this._connecting;

    this._connecting = this._doConnect().finally(() => {
      this._connecting = null;
    });

    return this._connecting;
  }

  async _doConnect() {
    await new Promise((resolve, reject) => {
      const ws  = new WebSocket(this._url, { headers: this._headers });
      const tid = setTimeout(() => {
        ws.terminate();
        reject(new Error(`MCP connect timeout (${this._timeout}ms): ${this._url}`));
      }, this._timeout);

      ws.on('open', () => {
        clearTimeout(tid);
        this._ws = ws; keepWsAlive(ws);
        resolve();
      });
      ws.on('error', (err) => {
        clearTimeout(tid);
        reject(err);
      });
      ws.on('message', (raw)  => this._onMessage(raw));
      ws.on('close',   ()     => this._onClose());
    });

    // MCP initialize handshake
    try {
      await this._rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities:    {},
        clientInfo:      { name: this._clientName, version: this._clientVersion }
      });
    } catch (err) {
      this._ws?.terminate(); // nobody would use, nor close, this socket
      this._ws = null;
      throw err;
    }

    this._notify('notifications/initialized', {});
  }

  async close() {
    if (!this._ws) return;
    this._ws.close();
    // _onClose() will handle cleanup of _ws and _pending
  }

  get isConnected() { return this._ws !== null; }

  // ─── Standard MCP methods ──────────────────────────────────────────────────

  async ping()                             { return this._rpc('ping', {}); }
  async listTools(params = {})             { return this._rpc('tools/list', this._clean(params)); }
  async listResources(params = {})         { return this._rpc('resources/list', this._clean(params)); }
  async listResourceTemplates(params = {}) { return this._rpc('resources/templates/list', this._clean(params)); }
  async readResource(uri)                  { return this._rpc('resources/read', { uri }); }
  async subscribeResource(uri)             { return this._rpc('resources/subscribe', { uri }); }
  async unsubscribeResource(uri)           { return this._rpc('resources/unsubscribe', { uri }); }
  async listPrompts(params = {})           { return this._rpc('prompts/list', this._clean(params)); }
  async getPrompt(name, args = {})         { return this._rpc('prompts/get', { name, arguments: this._clean(args) }); }
  async setLoggingLevel(level)             { return this._rpc('logging/setLevel', { level }); }
  async complete(ref, argument)            { return this._rpc('completion/complete', { ref, argument: this._clean(argument) }); }

  /**
   * Calls a tool by name with the given arguments.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {number} [timeout]  - Override instance timeout for this call only
   */
  async callTool(name, args = {}, timeout, { meta } = {}) {
    return this._rpc('tools/call', { name, arguments: this._clean(args), ...(meta ? { _meta: meta } : {}) }, timeout);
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

  _rpc(method, params, timeout) {
    return new Promise((resolve, reject) => {
      if (!this._ws) {
        return reject(new Error(`MCP WebSocket not connected: ${method}`));
      }

      const id  = ++this._requestId;
      const ms  = timeout ?? this._timeout;
      const tid = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP request timeout (${ms}ms): ${method}`));
      }, ms);

      this._pending.set(id, { resolve, reject, timer: tid });
      this._ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  _notify(method, params) {
    if (this._ws?.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
    }
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id === undefined || msg.id === null) return;

    const pending = this._pending.get(msg.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pending.delete(msg.id);

    if (msg.error) {
      const err  = new Error(msg.error.message || 'RPC error');
      err.code   = msg.error.code;
      err.method = msg.error.data?.method;
      pending.reject(err);
    } else {
      pending.resolve(msg.result);
    }
  }

  _onClose() {
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error('MCP WebSocket connection closed unexpectedly'));
    }
    this._pending.clear();
    this._ws = null;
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