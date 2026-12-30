// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const { EventSource } = require('eventsource');
const CallerCredentials = require('../../../application/helper/CallerCredentials.js');
const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');

/** Sent twice = done twice: repeated only when they never arrived. */
const SIDE_EFFECTS = new Set(['mcp.callTool', 'a2a.callTool', 'a2a.sendTask', 'a2a.replyTask']);

/**
 * AiGatewayClientHttpSse — HTTP + SSE client for AiGatewayHttpSseAdapter.
 * Exposes all AiGateway methods via JSON-RPC over a persistent SSE channel.
 *
 * Usage:
 *   const client = new AiGatewayClientHttpSse({ url: 'http://localhost:5002' });
 *   await client.connect();
 *   await client.a2aSendTask('my-agent', { message: { ... } });
 *   await client.close();
 */
module.exports = class AiGatewayClientHttpSse {

    /**
     * @param {object} opts
     * @param {string} opts.url
     * @param {string} [opts.pathPrefix='']
     * @param {object} [opts.headers={}]
     * @param {number} [opts.timeout=120000]
     */
    constructor({ url, pathPrefix = '', headers = {}, timeout = 120000 }) {
        const prefix = (pathPrefix || '').replace(/\/+$/, '');
        this._base = (url || '').replace(/\/+$/, '') + prefix;
        this._headers = headers;
        this._timeout = timeout;
        this._es = null;
        this._postUrl = null;
        this._pending = new Map();
        this._requestId = 0;
        this._metadata = {};
        this._connecting = null;
    }

    get isConnected() { return this._es !== null; }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async connect() {
        if (this._es) return;
        if (this._connecting) return this._connecting;
        this._connecting = this._doConnect().finally(() => { this._connecting = null; });
        return this._connecting;
    }

    async _doConnect() {
        await new Promise((resolve, reject) => {
            // const es  = new EventSource(`${this._base}/sse`, { headers: this._headers });
            const sseHeaders = this._headers;
            const es = new EventSource(`${this._base}/sse`, {
                fetch: (input, init) => fetch(input, {
                    ...init,
                    headers: { ...init?.headers, ...sseHeaders }
                })
            });
            const tid = setTimeout(() => { es.close(); reject(new Error(`AiGatewayClientHttpSse connect timeout: ${this._base}/sse`)); }, this._timeout);

            es.addEventListener('endpoint', (e) => {
                clearTimeout(tid);
                this._postUrl = e.data.startsWith('http') ? e.data : `${this._base}${e.data}`;
                this._es = es;
                resolve();
            });
            es.addEventListener('message', (e) => this._onMessage(e));
            es.onerror = (err) => {
                if (!this._es) { clearTimeout(tid); es.close(); reject(new Error(`AiGatewayClientHttpSse SSE error`)); }
                else this._onClose();
            };
        });
    }

    async close() {
        if (!this._es) return;
        this._es.close();
        this._es = null; this._postUrl = null;
        for (const { reject, timer } of this._pending.values()) {
            clearTimeout(timer); reject(new Error('AiGatewayClientHttpSse connection closed'));
        }
        this._pending.clear();
    }

    // ─── RPC ──────────────────────────────────────────────────────────────────

    /**
     * @param {string} method
     * @param {object} [params={}]
     * @param {object} [metadataOverride] - Merged on top of the connection's default
     *                                      metadata for this call only — e.g.
     *                                      { rolesOverride: { roles, username } },
     *                                      only honored server-side for trusted
     *                                      service connections.
     *
     * Retries up to twice (3 attempts total) on a dropped/stale SSE session
     * (server restarted mid-call, or the client's sessionId outlived the
     * server-side session — AiGatewayHttpSseAdapter's POST /rpc 400s with
     * "No active SSE session" in that race) or a raw network error —
     * reconnecting before each retry. Application errors (bad params, auth,
     * 4xx unrelated to the session) are not retried.
     */
    async _rpc(method, params = {}, metadataOverride) {
        return withRetry(
            () => this._rpcOnce(method, params, metadataOverride),
            { retries: 2, isRetryable: SIDE_EFFECTS.has(method) ? isUndeliveredError : isTransientError, beforeRetry: (err) => this._reconnect(err) }
        );
    }

    /**
     * Opens the channel again, unless a retry of another call already did: the channel is shared, and closing
     * it because of one call's HTTP error would lose the answers the others are waiting for.
     */
    async _reconnect(err) {
        if (this._es && (/HTTP 5\d\d/.test(err?.message || '') || (err?.postUrl && err.postUrl !== this._postUrl))) return;
        if (this._es) this._onClose();
        await this.connect();
    }

    async _rpcOnce(method, params = {}, metadataOverride) {
        if (!this._es) await this.connect();
        return new Promise((resolve, reject) => {
            if (!this._postUrl) return reject(new Error('AiGatewayClientHttpSse not connected'));
            const postUrl = this._postUrl;
            const id = ++this._requestId;
            const ms = this._timeout;
            const metadata = metadataOverride ? { ...this._metadata, ...metadataOverride } : this._metadata;
            const tid = setTimeout(() => { this._pending.delete(id); reject(new Error(`AiGatewayClientHttpSse timeout (${ms}ms): ${method}`)); }, ms);
            this._pending.set(id, { resolve, reject, timer: tid });
            fetch(postUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this._headers },
                body: JSON.stringify({ id, method, params, metadata })
            }).then(async res => {
                if (!res.ok) {
                    clearTimeout(tid); this._pending.delete(id);
                    const body = await res.json().catch(() => null);
                    reject(Object.assign(new Error(`HTTP ${res.status}: ${method}${body?.error ? ` — ${body.error}` : ''}`), { postUrl }));
                }
            }).catch(err => { clearTimeout(tid); this._pending.delete(id); reject(err); });
        });
    }

    _onMessage(e) {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
        const pending = this._pending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer); this._pending.delete(msg.id);
        msg.error ? pending.reject(this._rpcError(msg)) : pending.resolve(msg.result);
    }

    _onClose() {
        this._es?.close(); // or it goes on reconnecting by itself
        for (const { reject, timer } of this._pending.values()) { clearTimeout(timer); reject(new Error('AiGatewayClientHttpSse connection closed unexpectedly')); }
        this._pending.clear(); this._es = null; this._postUrl = null;
    }

    // ─── MCP: connections ──────────────────────────────────────────────────────
    async mcpAddConnection(connection) { return this._rpc('mcp.addConnection', connection); }
    async mcpGetConnection(name) { return this._rpc('mcp.getConnection', { name }); }
    async mcpUpdateConnection(connection) { return this._rpc('mcp.updateConnection', connection); }
    async mcpRemoveConnection(name) { return this._rpc('mcp.removeConnection', { name }); }
    async mcpRefreshConnection(name) { return this._rpc('mcp.refreshConnection', { name }); }
    async mcpListConnectionNames() { return this._rpc('mcp.listConnectionNames', {}); }
    async mcpSearchConnections(opts = {}) { return this._rpc('mcp.searchConnections', opts); }
    async mcpListTransportNames() { return this._rpc('mcp.listTransportNames', {}); }

    // ─── MCP: tools ───────────────────────────────────────────────────────────
    async mcpListTools(connectionName, opts = {}) { return this._rpc('mcp.listTools', { connectionName, opts }); }
    async mcpGetTool(toolName) { return this._rpc('mcp.getTool', { toolName }); }
    /** A tool by its registered name, as the task's caller sees it (tool transformation). */
    async a2aGetTool(toolName, rolesMetadata) { return this._rpc('a2a.getTool', { toolName }, this._rolesOverride(rolesMetadata)); }
    async mcpSaveTool(tool) { return this._rpc('mcp.saveTool', tool); }
    async mcpCallTool(toolName, args = {}) { return this._rpc('mcp.callTool', { toolName, args }); }
    async mcpSearchTools(opts = {}) { return this._rpc('mcp.searchTools', opts); }

    // ─── MCP: resources ───────────────────────────────────────────────────────
    async mcpListResources(connectionName, opts = {}) { return this._rpc('mcp.listResources', { connectionName, opts }); }
    async mcpReadResource(uri) { return this._rpc('mcp.readResource', { uri }); }
    async mcpSaveResource(resource) { return this._rpc('mcp.saveResource', resource); }
    async mcpSearchResources(opts = {}) { return this._rpc('mcp.searchResources', opts); }

    // ─── MCP: prompts ─────────────────────────────────────────────────────────
    async mcpListPrompts(connectionName, opts = {}) { return this._rpc('mcp.listPrompts', { connectionName, opts }); }
    async mcpGetPrompt(promptName, args = {}) { return this._rpc('mcp.getPrompt', { promptName, args }); }
    async mcpSavePrompt(prompt) { return this._rpc('mcp.savePrompt', prompt); }
    async mcpSearchPrompts(opts = {}) { return this._rpc('mcp.searchPrompts', opts); }
    async mcpRestServerRegisterService(config) { return this._rpc('mcp.restServerRegisterService', config); }

    // ─── A2A: connections ─────────────────────────────────────────────────────
    async a2aAddConnection(connection) { return this._rpc('a2a.addConnection', connection); }
    async a2aGetConnection(name) { return this._rpc('a2a.getConnection', { name }); }
    async a2aUpdateConnection(connection) { return this._rpc('a2a.updateConnection', connection); }
    async a2aRemoveConnection(name) { return this._rpc('a2a.removeConnection', { name }); }
    async a2aListConnectionNames() { return this._rpc('a2a.listConnectionNames', {}); }
    async a2aSearchConnections(opts = {}) { return this._rpc('a2a.searchConnections', opts); }
    async a2aListTransportNames() { return this._rpc('a2a.listTransportNames', {}); }

    // ─── A2A: agents ──────────────────────────────────────────────────────────
    async a2aRegister(connectionName, config) { return this._rpc('a2a.register', { connectionName, config }); }
    async a2aUnregister(agentName) { return this._rpc('a2a.unregister', { agentName }); }
    async a2aRefreshConnection(connectionName) { return this._rpc('a2a.refreshConnection', { connectionName }); }
    async a2aPublishAgents(connectionName, update = {}) { return this._rpc('a2a.publishAgents', { ...update, connectionName }); }
    async a2aListCards(opts = {}) { return this._rpc('a2a.listCards', opts); }
    async a2aGetCard(agentName) { return this._rpc('a2a.getCard', { agentName }); }
    async a2aWelcome(agentName, skill, data = {}) { return this._rpc('a2a.welcome', { agentName, skill, data }); }
    async a2aSearchCards(opts = {}) { return this._rpc('a2a.searchCards', opts); }
    async a2aSearchSkills(opts = {}) { return this._rpc('a2a.searchSkills', opts); }

    // ─── A2A: tasks ───────────────────────────────────────────────────────────
    async a2aSendTask(agentName, payload) { return this._rpc('a2a.sendTask', { agentName, payload }); }
    async a2aGetTask(agentName, taskId) { return this._rpc('a2a.getTask', { agentName, taskId }); }
    async a2aCancelTask(agentName, taskId) { return this._rpc('a2a.cancelTask', { agentName, taskId }); }
    async a2aReplyTask(agentName, taskId, payload) { return this._rpc('a2a.replyTask', { agentName, taskId, payload }); }
    async a2aFailTask(agentName, taskId, message) { return this._rpc('a2a.failTask', { agentName, taskId, message }); }
    async a2aDeleteTask(agentName, taskId) { return this._rpc('a2a.deleteTask', { agentName, taskId }); }
    /**
     * @param {string} taskId
     * @param {object} request
     * @param {object} [opts={}]
     * @param {object} [rolesMetadata] - { roles, username }.
     *                                   Only honored server-side for trusted service connections.
     */
    async a2aSend(taskId, request, opts = {}, rolesMetadata) {
        return this._rpc('a2a.send', { taskId, request, opts }, this._rolesOverride(rolesMetadata));
    }
    /**
     * @param {string} taskId
     * @param {string} toolName
     * @param {object} [args={}]
     * @param {object} [rolesMetadata] - { roles, username }.
     *                                   Only honored server-side for trusted service connections.
     */
    async a2aCallTool(taskId, toolName, args = {}, rolesMetadata) {
        return this._rpc('a2a.callTool', { taskId, toolName, args }, this._rolesOverride(rolesMetadata));
    }
    async a2aDelegateTask(opts, rolesMetadata) {
        return this._rpc('a2a.delegateTask', { opts }, this._rolesOverride(rolesMetadata));
    }

    // ─── A2A: trace ───────────────────────────────────────────────────────────
    async a2aGetTrace(taskId) { return this._rpc('a2a.getTrace', { taskId }); }
    async a2aGetTraceComplete(taskId) { return this._rpc('a2a.getTraceComplete', { taskId }); }
    async a2aDeleteTrace(taskId) { return this._rpc('a2a.deleteTrace', { taskId }); }

    // ─── A2A: authorization ───────────────────────────────────────────────────
    async a2aLoadAuthorization(config) { return this._rpc('a2a.loadAuthorization', config); }
    async a2aAddRole(name, opts = {}) { return this._rpc('a2a.addRole', { name, ...opts }); }
    async a2aListRoles() { return this._rpc('a2a.listRoles', {}); }
    async a2aGetRole(roleName) { return this._rpc('a2a.getRole', { roleName }); }
    async a2aUpdateRole(roleDef) { return this._rpc('a2a.updateRole', roleDef); }
    async a2aDeleteRole(roleName) { return this._rpc('a2a.deleteRole', { roleName }); }
    async a2aSearchRoles(opts = {}) { return this._rpc('a2a.searchRoles', opts); }
    async a2aAddPermission(name, opts = {}) { return this._rpc('a2a.addPermission', { name, ...opts }); }
    async a2aListPermissions() { return this._rpc('a2a.listPermissions', {}); }
    async a2aGetPermission(permissionName) { return this._rpc('a2a.getPermission', { permissionName }); }
    async a2aUpdatePermission(permDef) { return this._rpc('a2a.updatePermission', permDef); }
    async a2aDeletePermission(permissionName) { return this._rpc('a2a.deletePermission', { permissionName }); }
    async a2aSearchPermissions(opts = {}) { return this._rpc('a2a.searchPermissions', opts); }
    /**
     * @param {string} toolName
     * @param {object} [rolesMetadata] - { roles, username }.
     *                                   Only honored server-side for trusted service connections.
     */
    async a2aIsToolAllowed(toolName, rolesMetadata) {
        return this._rpc('a2a.isToolAllowed', { toolName }, this._rolesOverride(rolesMetadata));
    }
    async a2aIsSkillAllowed(skillName, rolesMetadata) {
        return this._rpc('a2a.isSkillAllowed', { skillName }, this._rolesOverride(rolesMetadata));
    }
    /**
     * Wraps a { roles, username, sessionId, traceparent } hint into the
     * metadata-override envelope expected server-side (rolesOverride), or
     * undefined if there's nothing to override. sessionId falls back to
     * rolesMetadata.origin.sessionId so callers can pass either the flat task
     * metadata shape or a resolved origin object. `traceparent` rides along independently of roles/username — it's
     * how a delegated sub-task's root span joins the parent's trace instead of
     * starting a new, unrelated one.
     * @param {object} [rolesMetadata]
     */
    _rolesOverride(rolesMetadata) {
        if (!rolesMetadata?.roles && !rolesMetadata?.traceparent && rolesMetadata?.toolTransformation === undefined) return undefined;
        return { rolesOverride: {
            roles: rolesMetadata.roles,
            username: rolesMetadata.username,
            sessionId: rolesMetadata.sessionId ?? rolesMetadata.origin?.sessionId ?? null,
            traceparent: rolesMetadata.traceparent ?? null,
            // Tool transformation version the task is pinned to.
            ...(rolesMetadata.toolTransformation !== undefined ? { toolTransformation: rolesMetadata.toolTransformation } : {}),
            // End user's bearer (non-enumerable on the agent's in-memory task
            // metadata, see CallerCredentials / AgentExecution) — the gateway
            // only honors it from a trusted service (IdentityResolver).
            ...this._callerAuthEnvelope(rolesMetadata)
        } };
    }
    /**
     * Rebuilds a gateway RPC error keeping its machine-readable fields
     * (code, httpStatus, upstream — see AiGatewayDispatcher.handle), so a
     * caller can tell e.g. an upstream 401 apart from any other failure.
     */
    _rpcError(msg) {
        const err = new Error(msg.error);
        if (msg.code) err.code = msg.code;
        if (Number.isInteger(msg.httpStatus)) err.httpStatus = msg.httpStatus;
        if (msg.upstream) err.upstream = msg.upstream;
        return err;
    }
    _callerAuthEnvelope(rolesMetadata) {
        const bearer = CallerCredentials.getBearer(rolesMetadata);
        return bearer ? { [CallerCredentials.ENVELOPE_KEY]: { bearer } } : {};
    }
    async a2aListToolsForRole(role) { return this._rpc('a2a.listToolsForRole', { role }); }
    async a2aListSkillsForRole(role) { return this._rpc('a2a.listSkillsForRole', { role }); }
    async a2aListResourcesForRole(role) { return this._rpc('a2a.listResourcesForRole', { role }); }
    async a2aListPromptsForRole(role) { return this._rpc('a2a.listPromptsForRole', { role }); }

    // ─── A2A: approvals ───────────────────────────────────────────────────────
    async a2aGetPendingApprovals(approvedBy) { return this._rpc('a2a.getPendingApprovals', { approvedBy }); }
    async a2aGetApproval(approvalId) { return this._rpc('a2a.getApproval', { approvalId }); }
    async a2aApproveTask(approvalId, reviewedBy, reviewNote) { return this._rpc('a2a.approveTask', { approvalId, reviewedBy, reviewNote }); }
    async a2aRejectTask(approvalId, reviewedBy, reviewNote) { return this._rpc('a2a.rejectTask', { approvalId, reviewedBy, reviewNote }); }

    // ─── A2A: conversations ───────────────────────────────────────────────────
    async a2aCreateConversation(username, agentName, skill, code) { return this._rpc('a2a.createConversation', { username, agentName, skill, code }); }
    async a2aGetConversation(id) { return this._rpc('a2a.getConversation', { id }); }
    async a2aGetConversationByCode(code) { return this._rpc('a2a.getConversationByCode', { code }); }
    async a2aInsertExchange(exchange) { return this._rpc('a2a.insertExchange', exchange); }
    async a2aGetExchange(exchangeId) { return this._rpc('a2a.getExchange', { exchangeId }); }
    async a2aUpdateExchange(exchangeId, patch) { return this._rpc('a2a.updateExchange', { exchangeId, patch }); }
    async a2aRemoveExchange(exchangeId) { return this._rpc('a2a.removeExchange', { exchangeId }); }
    async a2aRemoveConversation(id) { return this._rpc('a2a.removeConversation', { id }); }
    async a2aSearchConversations(opts = {}) { return this._rpc('a2a.searchConversations', opts); }
    async a2aSearchExchanges(opts = {}) { return this._rpc('a2a.searchExchanges', opts); }
    async a2aSaveExchangeTrace(entity) { return this._rpc('a2a.saveExchangeTrace', entity); }
    async a2aGetExchangeTrace(exchangeId) { return this._rpc('a2a.getExchangeTrace', { exchangeId }); }
    async a2aListExchangeTracesByConversationId(conversationId) { return this._rpc('a2a.listExchangeTracesByConversationId', { conversationId }); }
    async a2aListExchangeTracesByTaskId(taskId) { return this._rpc('a2a.listExchangeTracesByTaskId', { taskId }); }
    async a2aRemoveExchangeTrace(exchangeId) { return this._rpc('a2a.removeExchangeTrace', { exchangeId }); }

    // ─── LLM ──────────────────────────────────────────────────────────────────
    async llmCall(request) { return this._rpc('llm.call', request); }

    // ─── Status ───────────────────────────────────────────────────────────────
    async getUserInfo() { return this._rpc('gateway.getUserInfo', {}); }
    async getStatus() { return this._rpc('gateway.getStatus', {}); }
};