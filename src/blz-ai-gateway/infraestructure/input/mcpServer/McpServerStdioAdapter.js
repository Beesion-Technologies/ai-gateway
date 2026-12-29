// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('McpServerStdioAdapter');
const LogOutput = require('../../../application/helper/LogOutput.js');
const { Server }               = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  CompleteRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');

/**
 * McpServerStdioAdapter — stdio transport adapter for McpRestServer.
 *
 * Auth A — protecting THIS MCP server:
 *   Not applicable for stdio. The process is launched by a trusted host
 *   (e.g. Claude Desktop) and the OS enforces process-level isolation.
 *
 * Timeout:
 *   Pass `requestHandlerTimeout` (ms) to control how long the server waits
 *   for a handler to resolve before responding with a timeout error.
 *   Defaults to 60 000 ms (SDK default). Should be >= the client timeout
 *   configured in McpStdioClient to avoid race conditions.
 *
 *   Example:
 *   new McpServerStdioAdapter({ ..., requestHandlerTimeout: 120_000 })
 */
module.exports = class McpServerStdioAdapter {

  /**
   * @param {object} opts
   * @param {object} opts.mcpServer
   * @param {string} [opts.name='mcp-server']
   * @param {string} [opts.version='1.0.0']
   * @param {number} [opts.requestHandlerTimeout=60000] - ms before a handler times out
   */
  constructor({ mcpServer, name = 'mcp-server', version = '1.0.0', requestHandlerTimeout = 60_000 }) {
    this._mcpServer             = mcpServer;
    this._name                  = name;
    this._version               = version;
    this._requestHandlerTimeout = requestHandlerTimeout;
    this._server                = null;
    this._transport             = null;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
      // stdout carries the protocol from now on: every log line goes to stderr.
      LogOutput.reserveStdout();
    this._server = new Server(
      { name: this._name, version: this._version },
      {
        capabilities: {
          tools:       { listChanged: true },
          resources:   { subscribe: true, listChanged: true },
          prompts:     { listChanged: true },
          logging:     {},
          completions: {}
        },
        requestHandlerTimeout: this._requestHandlerTimeout  // overrides SDK default of 60 000 ms
      }
    );

    this._registerHandlers();
    // Duck-typed — lets any mcpServer implementation opt into pushing log
    // notifications back to the client over the same stdio JSON-RPC channel,
    // without this adapter depending on a concrete mcpServer class.
    this._mcpServer.setLogger?.(this.log.bind(this));

    this._transport = new StdioServerTransport();
    this._transport.onerror = (err) => log.error(`transport error: ${err.message}`);
    // StdioServerTransport.send() writes to process.stdout without an 'error'
    // listener of its own — a write after the parent process has closed the
    // pipe (e.g. a handler that resolves long after the caller gave up and
    // exited) emits an uncaught 'error' (EPIPE) that crashes the whole
    // process. Swallow it here instead.
    process.stdout.on('error', (err) => log.error(`stdout write error: ${err.message}`));
    await this._server.connect(this._transport);
    log.info(`${this._name} v${this._version} listening on stdio`);

    // Resolve when the transport closes (process exits or parent closes stdin)
    return new Promise(resolve => { this._transport.onclose = resolve; });
  }

  async stop() {
    if (!this._server) return;
    await this._server.close().catch(() => {});
    this._server    = null;
    this._transport = null;
  }

  /**
   * Sends an MCP logging notification (`notifications/message`) to the
   * connected client over the stdio transport. No-op before `start()` or
   * after `stop()`. Relies on the `logging` capability declared in `start()`.
   *
   * @param {object} opts
   * @param {string} [opts.level='info'] - RFC 5424 level (e.g. 'info', 'warning', 'error').
   * @param {string} [opts.logger]       - Optional logger name.
   * @param {*}      opts.data           - Arbitrary JSON-serializable payload.
   */
  async log({ level = 'info', logger, data } = {}) {
    if (!this._server) return;
    await this._server.sendLoggingMessage({ level, logger, data });
  }

  // ─── Handlers ──────────────────────────────────────────────────────────────

  _registerHandlers() {
    this._server.setRequestHandler(ListToolsRequestSchema,             async (r) => this._mcpServer.listTools(r.params));
    this._server.setRequestHandler(ListResourcesRequestSchema,         async (r) => this._mcpServer.listResources(r.params));
    this._server.setRequestHandler(ListResourceTemplatesRequestSchema, async (r) => this._mcpServer.listResourceTemplates(r.params));
    this._server.setRequestHandler(ReadResourceRequestSchema,          async (r) => this._mcpServer.readResource(r.params));
    this._server.setRequestHandler(SubscribeRequestSchema,             async (r) => this._mcpServer.subscribeResource(r.params));
    this._server.setRequestHandler(UnsubscribeRequestSchema,           async (r) => this._mcpServer.unsubscribeResource(r.params));
    this._server.setRequestHandler(ListPromptsRequestSchema,           async (r) => this._mcpServer.listPrompts(r.params));
    this._server.setRequestHandler(GetPromptRequestSchema,             async (r) => this._mcpServer.getPrompt(r.params));
    this._server.setRequestHandler(CompleteRequestSchema,              async (r) => this._mcpServer.complete(r.params));

    // stdio has no HTTP headers — pass empty object
    this._server.setRequestHandler(CallToolRequestSchema, async (r) =>
      this._mcpServer.callTool(r.params, { headers: {} })
    );
  }
};