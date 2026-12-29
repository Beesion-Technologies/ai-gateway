// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayClientContext = require('./GatewayClientContext.js');
const AiMcpClient          = require('./AiMcpClient.js');
const AiA2aClient          = require('./AiA2aClient.js');
const AiLlmClient          = require('./AiLlmClient.js');
const AiConversationClient = require('./AiConversationClient.js');

/**
 * GatewayClient — unified client for blz-ai-gateway.
 *
 * Facade composing four domain clients that share one GatewayClientContext
 * (RPC transport, /sessions WebSocket, telemetry, connect()/close() lifecycle):
 *   - mcp          → AiMcpClient
 *   - a2a          → AiA2aClient
 *   - llm          → AiLlmClient
 *   - conversation → AiConversationClient
 *
 * New code should prefer the domain clients directly (e.g. `client.mcp.mcpCallTool(...)`,
 * `client.conversation.getConversation(...)`). The flat `client.mcpCallTool(...)` /
 * `client.a2aCreateConversation(...)` methods below delegate to the same domain
 * clients and exist only so existing callers keep working unchanged.
 *
 * Consumers are transport-agnostic — they call the same methods regardless
 * of whether the underlying transport is HTTP, SSE or WebSocket.
 *
 * Methods that require WebSocket (sessionId) are no-ops when no
 * sessionTransport is configured.
 */
module.exports = class GatewayClient {

    /**
     * @param {object} opts
     * @param {object} opts.rpcTransport       - AiGatewayClient* (Http | HttpSse | WebSocket)
     * @param {object} [opts.sessionTransport] - GatewayClientWsTransport (WebSocket only)
     * @param {object} [opts.telemetry]        - ITelemetryAdapter.
     *   Exposed mainly so GatewayClientBuilder's `_dispatchMcp` can open a `tool.call`
     *   span for locally-executed `websocket-reverse` tool calls, and so `close()`
     *   below can flush it on shutdown (same pattern as `AiGateway.close()`).
     */
    constructor({ rpcTransport, sessionTransport = null, localMcpGateway = null, telemetry = null }) {
        const context = new GatewayClientContext({ rpcTransport, sessionTransport, localMcpGateway, telemetry });
        this._ctx = context;
        this.mcp = new AiMcpClient(context);
        this.a2a = new AiA2aClient(context);
        this.llm = new AiLlmClient(context);
        this.conversation = new AiConversationClient(context);
    }

    get telemetry() { return this._ctx.telemetry; }

    // ─── Session ──────────────────────────────────────────────────────────────

    get isConnected() { return this._ctx.isConnected; }

    // ─── Context & metadata ───────────────────────────────────────────────────────

    getUserInfo() { return this._ctx.getUserInfo(); }

    getMetadata(metadata = {}) { return this._ctx.getMetadata(metadata); }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async connect() { return this._ctx.connect(); }

    async close() { return this._ctx.close(); }

    // ─── Local MCP gateway ────────────────────────────────────────────────────
    async onMcpLog(connectionName, fn) { return this.mcp.onMcpLog(connectionName, fn); }

    // ─── MCP: connections ──────────────────────────────────────────────────────
    async mcpAddConnection(connection) { return this.mcp.mcpAddConnection(connection); }
    async mcpGetConnection(name) { return this.mcp.mcpGetConnection(name); }
    async mcpUpdateConnection(connectionName, connection) { return this.mcp.mcpUpdateConnection(connectionName, connection); }
    async mcpRemoveConnection(name) { return this.mcp.mcpRemoveConnection(name); }
    async mcpRefreshConnection(name) { return this.mcp.mcpRefreshConnection(name); }
    async mcpListConnectionNames() { return this.mcp.mcpListConnectionNames(); }
    async mcpSearchConnections(opts = {}) { return this.mcp.mcpSearchConnections(opts); }
    async mcpListTransportNames() { return this.mcp.mcpListTransportNames(); }

    // ─── MCP: tools ───────────────────────────────────────────────────────────
    async mcpListTools(connectionName, opts = {}) { return this.mcp.mcpListTools(connectionName, opts); }
    async mcpGetTool(toolName) { return this.mcp.mcpGetTool(toolName); }
    async mcpSaveTool(tool) { return this.mcp.mcpSaveTool(tool); }
    async mcpCallTool(toolName, args = {}) { return this.mcp.mcpCallTool(toolName, args); }
    async mcpSearchTools(opts = {}) { return this.mcp.mcpSearchTools(opts); }

    // ─── MCP: resources ───────────────────────────────────────────────────────
    async mcpListResources(connectionName, opts = {}) { return this.mcp.mcpListResources(connectionName, opts); }
    async mcpReadResource(uri) { return this.mcp.mcpReadResource(uri); }
    async mcpSaveResource(resource) { return this.mcp.mcpSaveResource(resource); }
    async mcpSearchResources(opts = {}) { return this.mcp.mcpSearchResources(opts); }

    // ─── MCP: prompts ─────────────────────────────────────────────────────────
    async mcpListPrompts(connectionName, opts = {}) { return this.mcp.mcpListPrompts(connectionName, opts); }
    async mcpGetPrompt(promptName, args = {}) { return this.mcp.mcpGetPrompt(promptName, args); }
    async mcpSavePrompt(prompt) { return this.mcp.mcpSavePrompt(prompt); }
    async mcpSearchPrompts(opts = {}) { return this.mcp.mcpSearchPrompts(opts); }
    async mcpRestServerRegisterService(config) { return this.mcp.mcpRestServerRegisterService(config); }

    // ─── A2A: connections ─────────────────────────────────────────────────────
    async a2aAddConnection(connection) { return this.a2a.a2aAddConnection(connection); }
    async a2aGetConnection(name) { return this.a2a.a2aGetConnection(name); }
    async a2aUpdateConnection(connection) { return this.a2a.a2aUpdateConnection(connection); }
    async a2aRemoveConnection(name) { return this.a2a.a2aRemoveConnection(name); }
    async a2aListConnectionNames() { return this.a2a.a2aListConnectionNames(); }
    async a2aSearchConnections(opts = {}) { return this.a2a.a2aSearchConnections(opts); }
    async a2aListTransportNames() { return this.a2a.a2aListTransportNames(); }

    // ─── A2A: agents ──────────────────────────────────────────────────────────
    async a2aRegister(connectionName, config) { return this.a2a.a2aRegister(connectionName, config); }
    async a2aUnregister(agentName) { return this.a2a.a2aUnregister(agentName); }
    async a2aRefreshConnection(connectionName) { return this.a2a.a2aRefreshConnection(connectionName); }
    async a2aPublishAgents(connectionName, update = {}) { return this.a2a.a2aPublishAgents(connectionName, update); }
    async a2aListCards(opts = {}) { return this.a2a.a2aListCards(opts); }
    async a2aGetCard(agentName) { return this.a2a.a2aGetCard(agentName); }
    async a2aWelcome(agentName, skill, data = {}) { return this.a2a.a2aWelcome(agentName, skill, data); }
    async a2aSearchCards(opts = {}) { return this.a2a.a2aSearchCards(opts); }
    async a2aSearchSkills(opts = {}) { return this.a2a.a2aSearchSkills(opts); }

    // ─── A2A: tasks ───────────────────────────────────────────────────────────
    async a2aSendTask(agentName, payload) { return this.a2a.a2aSendTask(agentName, payload); }
    async a2aGetTask(agentName, taskId) { return this.a2a.a2aGetTask(agentName, taskId); }
    async a2aCancelTask(agentName, taskId) { return this.a2a.a2aCancelTask(agentName, taskId); }
    async a2aReplyTask(agentName, taskId, payload) { return this.a2a.a2aReplyTask(agentName, taskId, payload); }
    async a2aFailTask(agentName, taskId, message) { return this.a2a.a2aFailTask(agentName, taskId, message); }
    async a2aDeleteTask(agentName, taskId) { return this.a2a.a2aDeleteTask(agentName, taskId); }
    async a2aCallTool(taskId, toolName, args = {}, rolesMetadata) { return this.a2a.a2aCallTool(taskId, toolName, args, rolesMetadata); }
    async a2aDelegateTask(opts, rolesMetadata) { return this.a2a.a2aDelegateTask(opts, rolesMetadata); }
    async a2aSend(taskId, request, opts = {}, rolesMetadata) { return this.a2a.a2aSend(taskId, request, opts, rolesMetadata); }

    // ─── A2A: trace ───────────────────────────────────────────────────────────
    async a2aGetTrace(taskId) { return this.a2a.a2aGetTrace(taskId); }
    async a2aGetTraceComplete(taskId) { return this.a2a.a2aGetTraceComplete(taskId); }
    async a2aDeleteTrace(taskId) { return this.a2a.a2aDeleteTrace(taskId); }

    // ─── A2A: authorization ───────────────────────────────────────────────────
    async a2aLoadAuthorization(config) { return this.a2a.a2aLoadAuthorization(config); }
    async a2aAddRole(name, opts = {}) { return this.a2a.a2aAddRole(name, opts); }
    async a2aListRoles() { return this.a2a.a2aListRoles(); }
    async a2aGetRole(roleName) { return this.a2a.a2aGetRole(roleName); }
    async a2aUpdateRole(roleDef) { return this.a2a.a2aUpdateRole(roleDef); }
    async a2aDeleteRole(roleName) { return this.a2a.a2aDeleteRole(roleName); }
    async a2aSearchRoles(opts = {}) { return this.a2a.a2aSearchRoles(opts); }
    async a2aAddPermission(name, opts = {}) { return this.a2a.a2aAddPermission(name, opts); }
    async a2aListPermissions() { return this.a2a.a2aListPermissions(); }
    async a2aGetPermission(permissionName) { return this.a2a.a2aGetPermission(permissionName); }
    async a2aUpdatePermission(permDef) { return this.a2a.a2aUpdatePermission(permDef); }
    async a2aDeletePermission(permissionName) { return this.a2a.a2aDeletePermission(permissionName); }
    async a2aSearchPermissions(opts = {}) { return this.a2a.a2aSearchPermissions(opts); }
    async a2aIsToolAllowed(toolName, rolesMetadata) { return this.a2a.a2aIsToolAllowed(toolName, rolesMetadata); }
    async a2aGetTool(toolName, rolesMetadata) { return this.a2a.a2aGetTool(toolName, rolesMetadata); }
    async a2aIsSkillAllowed(skillName, rolesMetadata) { return this.a2a.a2aIsSkillAllowed(skillName, rolesMetadata); }
    async a2aListToolsForRole(role) { return this.a2a.a2aListToolsForRole(role); }
    async a2aListSkillsForRole(role) { return this.a2a.a2aListSkillsForRole(role); }
    async a2aListResourcesForRole(role) { return this.a2a.a2aListResourcesForRole(role); }
    async a2aListPromptsForRole(role) { return this.a2a.a2aListPromptsForRole(role); }

    // ─── A2A: approvals ───────────────────────────────────────────────────────
    async a2aGetPendingApprovals(approvedBy) { return this.a2a.a2aGetPendingApprovals(approvedBy); }
    async a2aGetApproval(approvalId) { return this.a2a.a2aGetApproval(approvalId); }
    async a2aApproveTask(approvalId, reviewedBy, note) { return this.a2a.a2aApproveTask(approvalId, reviewedBy, note); }
    async a2aRejectTask(approvalId, reviewedBy, note) { return this.a2a.a2aRejectTask(approvalId, reviewedBy, note); }

    // ─── A2A: conversations (delegates to AiConversationClient) ──────────────
    async a2aCreateConversation(username, agentName, skill, code) { return this.conversation.createConversation(username, agentName, skill, code); }
    async a2aGetConversation(id) { return this.conversation.getConversation(id); }
    async a2aGetConversationByCode(code) { return this.conversation.getConversationByCode(code); }
    async a2aInsertExchange(exchange) { return this.conversation.insertExchange(exchange); }
    async a2aGetExchange(exchangeId) { return this.conversation.getExchange(exchangeId); }
    async a2aUpdateExchange(exchangeId, patch) { return this.conversation.updateExchange(exchangeId, patch); }
    async a2aRemoveExchange(exchangeId) { return this.conversation.removeExchange(exchangeId); }
    async a2aRemoveConversation(id) { return this.conversation.removeConversation(id); }
    async a2aSearchConversations(opts = {}) { return this.conversation.searchConversations(opts); }
    async a2aSearchExchanges(opts = {}) { return this.conversation.searchExchanges(opts); }
    async a2aSaveExchangeTrace(entity) { return this.conversation.saveExchangeTrace(entity); }
    async a2aGetExchangeTrace(exchangeId) { return this.conversation.getExchangeTrace(exchangeId); }
    async a2aListExchangeTracesByConversationId(conversationId) { return this.conversation.listExchangeTracesByConversationId(conversationId); }
    async a2aListExchangeTracesByTaskId(taskId) { return this.conversation.listExchangeTracesByTaskId(taskId); }
    async a2aRemoveExchangeTrace(exchangeId) { return this.conversation.removeExchangeTrace(exchangeId); }

    // ─── Sessions ─────────────────────────────────────────────────────────────
    async listSessions(filters = {}) { return this._ctx.listSessions(filters); }
    async cleanOrphanSessions() { return this._ctx.cleanOrphanSessions(); }
    async getSession(sessionId) { return this._ctx.getSession(sessionId); }
    async deleteSession(sessionId) { return this._ctx.deleteSession(sessionId); }

    // ─── LLM ──────────────────────────────────────────────────────────────────
    async llmCall(request) { return this.llm.llmCall(request); }

    // ─── Status ───────────────────────────────────────────────────────────────
    async getStatus() { return this._ctx.getStatus(); }
};
