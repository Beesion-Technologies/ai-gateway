// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AiMcpClient — MCP surface of the gateway client (connections, tools,
 * resources, prompts, and the local MCP gateway's log subscription).
 *
 * Thin delegator to the shared GatewayClientContext's RPC transport — see
 * GatewayClientContext for connect()/close()/metadata handling.
 */
module.exports = class AiMcpClient {

    /**
     * @param {import('./GatewayClientContext.js')} context
     */
    constructor(context) {
        this._ctx = context;
    }

    // ─── Local MCP gateway ────────────────────────────────────────────────────

    /**
     * Subscribes to a server-sent MCP notification (e.g. logging messages)
     * from a locally-spawned MCP server connection. Delegates to the
     * underlying McpGateway/client — see McpGateway.on() and the transport's
     * own on() implementation (e.g. McpStdioClient) for which methods are
     * actually wired.
     *
     * No-op (resolves to a no-op unsubscribe function) when this client has
     * no localMcpGateway configured (i.e. no `mcpServers` in config).
     *
     * @param {string}   connectionName - Name of the local mcpServers entry, e.g. 'blz-mcp-blazedpath'.
     * @param {Function} fn             - (params) => void
     * @returns {Promise<Function>} Unsubscribe function.
     */
    async onMcpLog(connectionName, fn) {
        const localMcpGateway = this._ctx.localMcpGateway;
        if (!localMcpGateway) return () => {};
        return localMcpGateway.on(connectionName, 'notifications/message', fn);
    }

    // ─── MCP: connections ──────────────────────────────────────────────────────
    async mcpAddConnection(connection) { return this._ctx.rpc.mcpAddConnection(connection); }
    async mcpGetConnection(name) { return this._ctx.rpc.mcpGetConnection(name); }
    async mcpUpdateConnection(connectionName, connection) { return this._ctx.rpc.mcpUpdateConnection(connectionName, connection); }
    async mcpRemoveConnection(name) { return this._ctx.rpc.mcpRemoveConnection(name); }
    async mcpRefreshConnection(name) { return this._ctx.rpc.mcpRefreshConnection(name); }
    async mcpListConnectionNames() { return this._ctx.rpc.mcpListConnectionNames(); }
    async mcpSearchConnections(opts = {}) { return this._ctx.rpc.mcpSearchConnections(opts); }
    async mcpListTransportNames() { return this._ctx.rpc.mcpListTransportNames(); }

    // ─── MCP: tools ───────────────────────────────────────────────────────────
    async mcpListTools(connectionName, opts = {}) { return this._ctx.rpc.mcpListTools(connectionName, opts); }
    async mcpGetTool(toolName) { return this._ctx.rpc.mcpGetTool(toolName); }
    async mcpSaveTool(tool) { return this._ctx.rpc.mcpSaveTool(tool); }
    async mcpCallTool(toolName, args = {}) { return this._ctx.rpc.mcpCallTool(toolName, args); }
    async mcpSearchTools(opts = {}) { return this._ctx.rpc.mcpSearchTools(opts); }

    // ─── MCP: resources ───────────────────────────────────────────────────────
    async mcpListResources(connectionName, opts = {}) { return this._ctx.rpc.mcpListResources(connectionName, opts); }
    async mcpReadResource(uri) { return this._ctx.rpc.mcpReadResource(uri); }
    async mcpSaveResource(resource) { return this._ctx.rpc.mcpSaveResource(resource); }
    async mcpSearchResources(opts = {}) { return this._ctx.rpc.mcpSearchResources(opts); }

    // ─── MCP: prompts ─────────────────────────────────────────────────────────
    async mcpListPrompts(connectionName, opts = {}) { return this._ctx.rpc.mcpListPrompts(connectionName, opts); }
    async mcpGetPrompt(promptName, args = {}) { return this._ctx.rpc.mcpGetPrompt(promptName, args); }
    async mcpSavePrompt(prompt) { return this._ctx.rpc.mcpSavePrompt(prompt); }
    async mcpSearchPrompts(opts = {}) { return this._ctx.rpc.mcpSearchPrompts(opts); }
    async mcpRestServerRegisterService(config) { return this._ctx.rpc.mcpRestServerRegisterService(config); }
};
