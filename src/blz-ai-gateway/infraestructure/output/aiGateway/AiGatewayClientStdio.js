// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('AiGatewayClientStdio');
const fs       = require('fs');
const CallerCredentials = require('../../../application/helper/CallerCredentials.js');
const os       = require('os');
const path     = require('path');
const { spawn }  = require('child_process');
const readline   = require('readline');
const Helpers    = require('@beesionllc/commons').Helpers;

/**
 * AiGatewayClientStdio — stdio client for AiGatewayStdioAdapter.
 * Spawns a child process running AiGatewayStdioAdapter and exposes
 * all AiGateway methods via JSON-RPC over stdio.
 *
 * Usage:
 *   const client = new AiGatewayClientStdio({ command: 'node', args: ['./gateway.js'] });
 *   await client.connect();
 *   await client.a2aSendTask('my-agent', { message: { ... } });
 *   await client.close();
 */
module.exports = class AiGatewayClientStdio {

    /**
     * @param {object}   opts
     * @param {string}   opts.command
     * @param {string[]|Array<{key:string,value:string}>} [opts.args=[]]
     * @param {Array<{key:string,value:string}>} [opts.env=[]]
     * @param {Array<{key:string,value:string}>} [opts.npmrc=[]]
     * @param {string}   [opts.cwd=process.cwd()]
     * @param {number}   [opts.timeout=120000]
     */
    constructor({ command, args = [], env = [], npmrc = [], cwd = process.cwd(), timeout = 120000 }) {
        this._command      = command;
        this._args         = args;
        this._env          = env;
        this._npmrc        = npmrc;
        this._cwd          = cwd;
        this._timeout      = timeout;
        this._process      = null;
        this._rl           = null;
        this._pending      = new Map();
        this._requestId    = 0;
        this._tmpNpmrcPath = null;
    }

    get isConnected() { return this._process !== null; }

    // ─── Lifecycle ─────────────────────────────────────────────────────────────

    async connect() {
        if (this._process) return;

        const npmrc = Helpers.resolveEnvDeep(this._npmrc);
        const _env  = Helpers.resolveEnvDeep(this._env);
        const _args = Helpers.resolveEnvDeep(this._args);
        const soldEnv = Array.isArray(_env) && _env.length > 0
            ? _env.map(e => ({ [e.key]: e.value })).reduce((a, b) => ({ ...a, ...b }), {})
            : {};
        const env = { ...process.env, ...soldEnv };
        let cwd = this._cwd;

        if (Array.isArray(npmrc) && npmrc.length > 0) {
            const content = npmrc.map(p => `${p.key}=${p.value}`).join(os.EOL) + os.EOL;
            this._tmpNpmrcPath = path.join(os.tmpdir(), `.npmrc_aigw_${Date.now()}_${Math.random().toString(36).slice(2)}`);
            fs.writeFileSync(this._tmpNpmrcPath, content, 'utf8');
            env.npm_config_userconfig = this._tmpNpmrcPath;
            cwd = os.tmpdir();
        }

        try {
            this._process = spawn(this._command, _args, { stdio: ['pipe', 'pipe', 'inherit'], env, cwd });
            this._rl = readline.createInterface({ input: this._process.stdout, terminal: false, crlfDelay: Infinity });
            this._rl.on('line', (line) => this._onLine(line));
            const child = this._process;
            // Only for the child in use: a late event of the previous one says nothing about the new one.
            const ended = (reason) => {
                if (this._process !== child) return;
                this._process = null;
                this._rejectAll(reason);
                this._cleanupTmpNpmrc();
            };
            child.on('error', (err) => { log.error('process error', { err }); ended(err.message); }); // e.g. it could not be started
            child.stdin.on('error', (err) => ended(err.message)); // it closed its input or died: without a listener this ends the gateway
            child.on('exit', (code) => { log.warn(`process exited with code ${code}`, { code }); ended(`Process exited with code ${code}`); });
        } catch (err) {
            this._process = null; this._cleanupTmpNpmrc(); throw err;
        }
    }

    async close() {
        if (!this._process) return;
        this._rl?.close();
        this._process.stdin.end();
        this._process.kill();
        this._process = null;
        this._cleanupTmpNpmrc();
    }

    // ─── RPC ──────────────────────────────────────────────────────────────────

    /**
     * @param {string} method
     * @param {object} [params={}]
     * @param {object} [metadataOverride] - Merged on top of the connection's default
     *                                      metadata for this call only. Note:
     *                                      AiGatewayStdioAdapter uses a single fixed
     *                                      metadata for the whole process and does
     *                                      not currently honor per-call overrides.
     */
    async _rpc(method, params = {}, metadataOverride) {
        if (!this._process) await this.connect();
        return new Promise((resolve, reject) => {
            if (!this._process) return reject(new Error('AiGatewayClientStdio not connected'));
            const id  = ++this._requestId;
            const metadata = metadataOverride ? { ...this._metadata, ...metadataOverride } : this._metadata;
            const tid = setTimeout(() => { this._pending.delete(id); reject(new Error(`AiGatewayClientStdio timeout (${this._timeout}ms): ${method}`)); }, this._timeout);
            this._pending.set(id, { resolve, reject, timer: tid });
            this._process.stdin.write(JSON.stringify({ id, method, params, metadata }) + '\n');
        });
    }

    _onLine(line) {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg; try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
        const pending = this._pending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer); this._pending.delete(msg.id);
        msg.error ? pending.reject(this._rpcError(msg)) : pending.resolve(msg.result);
    }

    _rejectAll(reason) {
        for (const { reject, timer } of this._pending.values()) { clearTimeout(timer); reject(new Error(`[AiGatewayClientStdio] ${reason}`)); }
        this._pending.clear();
    }

    _cleanupTmpNpmrc() {
        if (this._tmpNpmrcPath) { try { fs.unlinkSync(this._tmpNpmrcPath); } catch (_) {} this._tmpNpmrcPath = null; }
    }

    // ─── MCP: connections ──────────────────────────────────────────────────────
    async mcpAddConnection(connection)                   { return this._rpc('mcp.addConnection', connection); }
    async mcpGetConnection(name)                         { return this._rpc('mcp.getConnection', { name }); }
    async mcpUpdateConnection(connection)                { return this._rpc('mcp.updateConnection', connection); }
    async mcpRemoveConnection(name)                      { return this._rpc('mcp.removeConnection', { name }); }
    async mcpRefreshConnection(name)                     { return this._rpc('mcp.refreshConnection', { name }); }
    async mcpListConnectionNames()                       { return this._rpc('mcp.listConnectionNames', {}); }
    async mcpSearchConnections(opts = {})                { return this._rpc('mcp.searchConnections', opts); }
    async mcpListTransportNames()                        { return this._rpc('mcp.listTransportNames', {}); }

    // ─── MCP: tools ───────────────────────────────────────────────────────────
    async mcpListTools(connectionName, opts = {})        { return this._rpc('mcp.listTools', { connectionName, opts }); }
    async mcpGetTool(toolName)                           { return this._rpc('mcp.getTool', { toolName }); }
    /** A tool by its registered name, as the task's caller sees it (tool transformation). */
    async a2aGetTool(toolName, rolesMetadata) { return this._rpc('a2a.getTool', { toolName }, this._rolesOverride(rolesMetadata)); }
    async mcpSaveTool(tool)                              { return this._rpc('mcp.saveTool', tool); }
    async mcpCallTool(toolName, args = {})               { return this._rpc('mcp.callTool', { toolName, args }); }
    async mcpSearchTools(opts = {})                      { return this._rpc('mcp.searchTools', opts); }

    // ─── MCP: resources ───────────────────────────────────────────────────────
    async mcpListResources(connectionName, opts = {})    { return this._rpc('mcp.listResources', { connectionName, opts }); }
    async mcpReadResource(uri)                           { return this._rpc('mcp.readResource', { uri }); }
    async mcpSaveResource(resource)                      { return this._rpc('mcp.saveResource', resource); }
    async mcpSearchResources(opts = {})                  { return this._rpc('mcp.searchResources', opts); }

    // ─── MCP: prompts ─────────────────────────────────────────────────────────
    async mcpListPrompts(connectionName, opts = {})      { return this._rpc('mcp.listPrompts', { connectionName, opts }); }
    async mcpGetPrompt(promptName, args = {})            { return this._rpc('mcp.getPrompt', { promptName, args }); }
    async mcpSavePrompt(prompt)                          { return this._rpc('mcp.savePrompt', prompt); }
    async mcpSearchPrompts(opts = {})                    { return this._rpc('mcp.searchPrompts', opts); }
    async mcpRestServerRegisterService(config)           { return this._rpc('mcp.restServerRegisterService', config); }

    // ─── A2A: connections ─────────────────────────────────────────────────────
    async a2aAddConnection(connection)                   { return this._rpc('a2a.addConnection', connection); }
    async a2aGetConnection(name)                         { return this._rpc('a2a.getConnection', { name }); }
    async a2aUpdateConnection(connection)                { return this._rpc('a2a.updateConnection', connection); }
    async a2aRemoveConnection(name)                      { return this._rpc('a2a.removeConnection', { name }); }
    async a2aListConnectionNames()                       { return this._rpc('a2a.listConnectionNames', {}); }
    async a2aSearchConnections(opts = {})                { return this._rpc('a2a.searchConnections', opts); }
    async a2aListTransportNames()                        { return this._rpc('a2a.listTransportNames', {}); }

    // ─── A2A: agents ──────────────────────────────────────────────────────────
    async a2aRegister(connectionName, config)            { return this._rpc('a2a.register', { connectionName, config }); }
    async a2aUnregister(agentName) { return this._rpc('a2a.unregister', { agentName }); }
    async a2aRefreshConnection(connectionName) { return this._rpc('a2a.refreshConnection', { connectionName }); }
    async a2aPublishAgents(connectionName, update = {}) { return this._rpc('a2a.publishAgents', { ...update, connectionName }); }
    async a2aListCards(opts = {})                        { return this._rpc('a2a.listCards', opts); }
    async a2aGetCard(agentName)                          { return this._rpc('a2a.getCard', { agentName }); }
    async a2aWelcome(agentName, skill, data = {})        { return this._rpc('a2a.welcome', { agentName, skill, data }); }
    async a2aSearchCards(opts = {})                      { return this._rpc('a2a.searchCards', opts); }
    async a2aSearchSkills(opts = {})                     { return this._rpc('a2a.searchSkills', opts); }

    // ─── A2A: tasks ───────────────────────────────────────────────────────────
    async a2aSendTask(agentName, payload)                { return this._rpc('a2a.sendTask', { agentName, payload }); }
    async a2aGetTask(agentName, taskId)                  { return this._rpc('a2a.getTask', { agentName, taskId }); }
    async a2aCancelTask(agentName, taskId)               { return this._rpc('a2a.cancelTask', { agentName, taskId }); }
    async a2aReplyTask(agentName, taskId, payload)       { return this._rpc('a2a.replyTask', { agentName, taskId, payload }); }
    async a2aFailTask(agentName, taskId, message)        { return this._rpc('a2a.failTask', { agentName, taskId, message }); }
    async a2aDeleteTask(agentName, taskId)               { return this._rpc('a2a.deleteTask', { agentName, taskId }); }
    /**
     * @param {string} taskId
     * @param {string} toolName
     * @param {object} [args={}]
     * @param {object} [rolesMetadata] - { roles, username }.
     */
    async a2aCallTool(taskId, toolName, args = {}, rolesMetadata) {
        return this._rpc('a2a.callTool', { taskId, toolName, args }, this._rolesOverride(rolesMetadata));
    }
    async a2aDelegateTask(opts, rolesMetadata) {
        return this._rpc('a2a.delegateTask', { opts }, this._rolesOverride(rolesMetadata));
    }

    // ─── A2A: trace ───────────────────────────────────────────────────────────
    async a2aGetTrace(taskId)                            { return this._rpc('a2a.getTrace', { taskId }); }
    async a2aGetTraceComplete(taskId)                    { return this._rpc('a2a.getTraceComplete', { taskId }); }
    async a2aDeleteTrace(taskId)                         { return this._rpc('a2a.deleteTrace', { taskId }); }

    // ─── A2A: authorization ───────────────────────────────────────────────────
    async a2aLoadAuthorization(config)                   { return this._rpc('a2a.loadAuthorization', config); }
    async a2aAddRole(name, opts = {})                    { return this._rpc('a2a.addRole', { name, ...opts }); }
    async a2aListRoles()                                 { return this._rpc('a2a.listRoles', {}); }
    async a2aGetRole(roleName)                           { return this._rpc('a2a.getRole', { roleName }); }
    async a2aUpdateRole(roleDef)                         { return this._rpc('a2a.updateRole', roleDef); }
    async a2aDeleteRole(roleName)                        { return this._rpc('a2a.deleteRole', { roleName }); }
    async a2aSearchRoles(opts = {})                      { return this._rpc('a2a.searchRoles', opts); }
    async a2aAddPermission(name, opts = {})              { return this._rpc('a2a.addPermission', { name, ...opts }); }
    async a2aListPermissions()                           { return this._rpc('a2a.listPermissions', {}); }
    async a2aGetPermission(permissionName)               { return this._rpc('a2a.getPermission', { permissionName }); }
    async a2aUpdatePermission(permDef)                   { return this._rpc('a2a.updatePermission', permDef); }
    async a2aDeletePermission(permissionName)            { return this._rpc('a2a.deletePermission', { permissionName }); }
    async a2aSearchPermissions(opts = {})                { return this._rpc('a2a.searchPermissions', opts); }
    /**
     * @param {string} toolName
     * @param {object} [rolesMetadata] - { roles, username }.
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
    async a2aListToolsForRole(role)                      { return this._rpc('a2a.listToolsForRole', { role }); }
    async a2aListSkillsForRole(role)                     { return this._rpc('a2a.listSkillsForRole', { role }); }
    async a2aListResourcesForRole(role)                  { return this._rpc('a2a.listResourcesForRole', { role }); }
    async a2aListPromptsForRole(role)                    { return this._rpc('a2a.listPromptsForRole', { role }); }

    // ─── A2A: approvals ───────────────────────────────────────────────────────
    async a2aGetPendingApprovals(approvedBy)             { return this._rpc('a2a.getPendingApprovals', { approvedBy }); }
    async a2aGetApproval(approvalId)                     { return this._rpc('a2a.getApproval', { approvalId }); }
    async a2aApproveTask(approvalId, reviewedBy, reviewNote) { return this._rpc('a2a.approveTask', { approvalId, reviewedBy, reviewNote }); }
    async a2aRejectTask(approvalId, reviewedBy, reviewNote)  { return this._rpc('a2a.rejectTask', { approvalId, reviewedBy, reviewNote }); }

    // ─── A2A: conversations ───────────────────────────────────────────────────
    async a2aCreateConversation(username, agentName, skill, code) { return this._rpc('a2a.createConversation', { username, agentName, skill, code }); }
    async a2aGetConversation(id)                         { return this._rpc('a2a.getConversation', { id }); }
    async a2aGetConversationByCode(code)                 { return this._rpc('a2a.getConversationByCode', { code }); }
    async a2aInsertExchange(exchange)                    { return this._rpc('a2a.insertExchange', exchange); }
    async a2aGetExchange(exchangeId)                     { return this._rpc('a2a.getExchange', { exchangeId }); }
    async a2aUpdateExchange(exchangeId, patch)           { return this._rpc('a2a.updateExchange', { exchangeId, patch }); }
    async a2aRemoveExchange(exchangeId)                  { return this._rpc('a2a.removeExchange', { exchangeId }); }
    async a2aRemoveConversation(id)                      { return this._rpc('a2a.removeConversation', { id }); }
    async a2aSearchConversations(opts = {})              { return this._rpc('a2a.searchConversations', opts); }
    async a2aSearchExchanges(opts = {})                  { return this._rpc('a2a.searchExchanges', opts); }
    async a2aSaveExchangeTrace(entity)                   { return this._rpc('a2a.saveExchangeTrace', entity); }
    async a2aGetExchangeTrace(exchangeId)                { return this._rpc('a2a.getExchangeTrace', { exchangeId }); }
    async a2aListExchangeTracesByConversationId(conversationId)     { return this._rpc('a2a.listExchangeTracesByConversationId', { conversationId }); }
    async a2aListExchangeTracesByTaskId(taskId) { return this._rpc('a2a.listExchangeTracesByTaskId', { taskId }); }
    async a2aRemoveExchangeTrace(exchangeId)             { return this._rpc('a2a.removeExchangeTrace', { exchangeId }); }

    // ─── LLM ──────────────────────────────────────────────────────────────────
    async llmCall(request)                               { return this._rpc('llm.call', request); }

    // ─── Status ───────────────────────────────────────────────────────────────
    async getUserInfo()                              { return this._rpc('gateway.getUserInfo', {}); }
    async getStatus()                                    { return this._rpc('gateway.getStatus', {}); }
};