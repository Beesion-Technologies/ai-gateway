// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * McpInProcessClient — the `inprocess` MCP transport: an MCP client over a server
 * object living in the same process (e.g. KnowledgeMcpServer). No wire, no
 * serialization; unlike the other transports it receives the caller's metadata on
 * every tool call (McpGateway._invokeTool), so the server can scope by Tenant.
 *
 * Server contract: listTools() → { tools }, callTool(name, args, metadata) → MCP result;
 * optional listResources() / listPrompts().
 */
module.exports = class McpInProcessClient {

    constructor(server) {
        if (!server || typeof server.callTool !== 'function') throw new Error('[McpInProcessClient] unknown in-process MCP server');
        this._server = server;
        this.isConnected = false;
    }

    async connect() { this.isConnected = true; }
    async close() { this.isConnected = false; }
    async ping() { return {}; }
    async getStatus() { return { connected: this.isConnected, transport: 'inprocess' }; }

    async listTools() { return this._server.listTools(); }
    async listResources() { return this._server.listResources?.() ?? { resources: [] }; }
    async listPrompts() { return this._server.listPrompts?.() ?? { prompts: [] }; }
    async listResourceTemplates() { return { resourceTemplates: [] }; }

    /** @param {{ metadata?: object }} [opts] - the caller's metadata (McpGateway passes it for this transport) */
    async callTool(name, args = {}, { metadata = {} } = {}) {
        return this._server.callTool(name, args, metadata);
    }
};
