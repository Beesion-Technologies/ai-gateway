// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpStdioClient');
const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { Client }              = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { LoggingMessageNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
const Helpers                 = require('@beesionllc/commons').Helpers;

// Server-sent notification methods this client can subscribe to via on().
// Extend as more methods need wiring — each entry maps the MCP method name
// to the zod schema the SDK Client uses to validate/parse it.
const NOTIFICATION_SCHEMAS = {
  'notifications/message': LoggingMessageNotificationSchema
};

/**
 * McpStdioClient — MCP client over stdio.
 *
 * Auth A (protecting the MCP server):
 *   Not applicable — stdio processes are trusted by the OS.
 *
 * NPM private registry (npmrc):
 *   When the MCP server package is hosted in a private npm registry,
 *   pass an `npmrc` array of { key, value } objects with the required npm config entries.
 *   A temporary .npmrc file will be generated at runtime and passed to
 *   npx via npm_config_userconfig — no filesystem setup required.
 *
 *   Example:
 *   [
 *     { key: '@myscope:registry', value: 'https://my-npm.example.com/repository/npm/' },
 *     { key: '//my-npm.example.com/repository/npm/:_auth', value: 'base64token==' },
 *     { key: '//my-npm.example.com/repository/npm/:always-auth', value: 'true' }
 *   ]
 *
 * Timeout:
 *   Controlled via MCP_TIMEOUT (or MCP_TOOL_TIMEOUT) in the `env` array — parsed to a number
 *   and applied as the request timeout (ms) on every callTool()/callToolWithAuth() call, since
 *   the underlying @modelcontextprotocol/sdk Client has no client-wide timeout option; timeout
 *   is only accepted per-request (RequestOptions.timeout on request()/callTool()'s 3rd argument).
 *   Without this, every call silently falls back to the SDK's built-in 60 000 ms default.
 *   Override a single call without changing the client-wide default via callTool's own
 *   `options` argument, e.g. callTool('slowTool', args, { timeout: 300000 }).
 *
 *   Example:
 *   env: [{ key: 'MCP_TIMEOUT', value: '120000' }]  // 2 minutes, applies to every call
 */
module.exports = class McpStdioClient {

  /**
   * @param {object}   opts
   * @param {string}   opts.command
   * @param {string[]|Array<{key:string,value:string}>} [opts.args=[]]
   * @param {Array<{key:string,value:string}>} [opts.env=[]]    - Environment variables for the child process.
   *                                                               Also controls client-side timeout via
   *                                                               MCP_TIMEOUT or MCP_TOOL_TIMEOUT (ms).
   *                                                               Include auth vars here for Auth B via env:
   *                                                               [{ key: 'MCP_BEARER_TOKEN', value: 'xxx' }]
   * @param {Array<{key:string,value:string}>} [opts.npmrc=[]]  - npm config entries written as a temporary .npmrc.
   *                                                               Used for private registry authentication with npx.
   * @param {string}   [opts.cwd=process.cwd()]
   * @param {string}   [opts.clientName='mcp-client']
   * @param {string}   [opts.clientVersion='1.0.0']
   */
  constructor({ command, args = [], env = [], npmrc = [], cwd = process.cwd(), clientName = 'mcp-client', clientVersion = '1.0.0' }) {
    this._command       = command;
    this._args          = args;
    this._env           = env;
    this._npmrc         = npmrc;
    this._cwd           = cwd;
    this._clientName    = clientName;
    this._clientVersion = clientVersion;
    this._client        = null;
    this._transport     = null;
    this._tmpNpmrcPath  = null;
    this._notificationListeners = new Map(); // method -> Set<fn>
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._client) return;

    const npmrc = Helpers.resolveEnvDeep(this._npmrc);
    const _env  = Helpers.resolveEnvDeep(this._env);
    const _args = Helpers.resolveEnvDeep(this._args);

    const soldEnv = Array.isArray(_env) && _env.length > 0
      ? _env.map(e => ({ [e.key]: e.value })).reduce((a, b) => ({ ...a, ...b }), {})
      : {};
    const env = { ...process.env, ...soldEnv };

    // Write temporary .npmrc for private registry auth if needed.
    // Cleaned up in finally to avoid orphaned files on connect failure.
    if (Array.isArray(npmrc) && npmrc.length > 0) {
      const content = npmrc.map(p => `${p.key}=${p.value}`).join(os.EOL) + os.EOL;
      this._tmpNpmrcPath = path.join(os.tmpdir(), `.npmrc_mcp_${Date.now()}_${Math.random().toString(36).slice(2)}`);
      fs.writeFileSync(this._tmpNpmrcPath, content, 'utf8');
      env.npm_config_userconfig = this._tmpNpmrcPath;
    }

    try {
      this._transport = new StdioClientTransport({
        command: this._command,
        args:    _args,
        env,
        cwd:     this._cwd
      });
      // Client has no client-wide request timeout option — this.callTool()/callToolWithAuth()
      // apply this per-call instead (RequestOptions.timeout), the SDK's only real lever.
      this._requestTimeoutMs = parseInt(env.MCP_TIMEOUT || env.MCP_TOOL_TIMEOUT || '60000', 10);
      this._client = new Client(
        { name: this._clientName, version: this._clientVersion },
        { capabilities: {} }
      );
      await this._client.connect(this._transport);
      // The child ended: the next call starts another one.
      const client = this._client;
      client.onclose = () => { if (this._client === client) { this._client = null; this._transport = null; this._notificationListeners.clear(); this._cleanupTmpNpmrc(); } };
    } catch (err) {
      this._client    = null;
      this._transport = null;
      this._cleanupTmpNpmrc();
      throw err;
    }
  }

  async close() {
    if (!this._client) return;
    await this._client.close().catch(() => { });
    this._client    = null;
    this._transport = null;
    this._notificationListeners.clear();
    this._cleanupTmpNpmrc();
  }

  get isConnected() { return this._client !== null; }

  /**
   * Registers a listener for a server-sent MCP notification (e.g. logging
   * messages pushed via `notifications/message`). Must be called after
   * connect() — see NOTIFICATION_SCHEMAS for the methods currently wired.
   *
   * @param {string}   method - MCP notification method, e.g. 'notifications/message'.
   * @param {Function} fn     - (params) => void
   * @returns {Function} Unsubscribe function. No-op if method is unsupported
   *                      or the client isn't connected yet.
   */
  on(method, fn) {
    const schema = NOTIFICATION_SCHEMAS[method];
    if (!schema || !this._client) return () => {};

    if (!this._notificationListeners.has(method)) {
      this._notificationListeners.set(method, new Set());
      this._client.setNotificationHandler(schema, (notification) => {
        for (const cb of this._notificationListeners.get(method)) {
          try {
            cb(notification.params);
          } catch (err) {
            log.error(`notification listener error: ${err.message}`);
          }
        }
      });
    }
    this._notificationListeners.get(method).add(fn);
    return () => this._notificationListeners.get(method)?.delete(fn);
  }

  // ─── Standard MCP methods ──────────────────────────────────────────────────

  async ping()                             { return this._client.ping(); }
  async listTools(params = {})             { return this._client.listTools(this._clean(params)); }
  async listResources(params = {})         { return this._client.listResources(this._clean(params)); }
  async listResourceTemplates(params = {}) { return this._client.listResourceTemplates(this._clean(params)); }
  async readResource(uri)                  { return this._client.readResource({ uri }); }
  async subscribeResource(uri)             { return this._client.subscribeResource({ uri }); }
  async unsubscribeResource(uri)           { return this._client.unsubscribeResource({ uri }); }
  async listPrompts(params = {})           { return this._client.listPrompts(this._clean(params)); }
  async getPrompt(name, args = {})         { return this._client.getPrompt({ name, arguments: this._clean(args) }); }
  async setLoggingLevel(level)             { return this._client.setLoggingLevel({ level }); }
  async complete(ref, argument)            { return this._client.complete({ ref, argument: this._clean(argument) }); }

  /**
   * Calls a tool by name with the given arguments.
   * For per-call Auth B credentials use callToolWithAuth() instead.
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {object} [options={}] - Forwarded to the SDK's request() as RequestOptions.
   *                                 timeout (ms) defaults to MCP_TIMEOUT/MCP_TOOL_TIMEOUT
   *                                 from connect(); pass { timeout: N } to override just
   *                                 this call (e.g. a tool known to run long).
   */
  async callTool(name, args = {}, options = {}) {
    // `meta` is the MCP request `_meta` (see McpGateway), not an SDK RequestOption.
    const { meta, ...requestOptions } = options || {};
    return this._client.callTool(
      { name, arguments: this._clean(args), ...(meta ? { _meta: meta } : {}) },
      undefined,
      { timeout: this._requestTimeoutMs, ...requestOptions }
    );
  }

  /**
   * Calls a tool injecting credentials as __auth_* arguments.
   * These are resolved server-side with highest priority,
   * overriding environment variables and service config credentials.
   *
   * Useful when credentials are dynamic (e.g. short-lived tokens).
   *
   * @param {string} name
   * @param {object} [args={}]
   * @param {object} [auth={}]
   * @param {object} [options={}] - Same as callTool()'s options (e.g. { timeout: N }).
   *
   * Bearer:  { token: 'xxx' }
   * Basic:   { username: 'u', password: 'p' }
   * API Key: { apikey_header: 'X-Api-Key', apikey_value: 'xxx' }
   */
  async callToolWithAuth(name, args = {}, auth = {}, options = {}) {
    return this._client.callTool(
      { name, arguments: this._clean({ ...args, ...this._buildAuthArgs(auth) }) },
      undefined,
      { timeout: this._requestTimeoutMs, ...options }
    );
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /** Removes the temporary .npmrc file if one was created. */
  _cleanupTmpNpmrc() {
    if (this._tmpNpmrcPath) {
      try { fs.unlinkSync(this._tmpNpmrcPath); } catch (_) { }
      this._tmpNpmrcPath = null;
    }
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