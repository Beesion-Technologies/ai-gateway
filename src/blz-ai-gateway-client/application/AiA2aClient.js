// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AiA2aClient — A2A surface of the gateway client: connections, agents,
 * tasks, trace, authorization and approvals.
 *
 * Conversation/exchange history lives in AiConversationClient instead — see
 * that file's docblock for why it's split out despite being `a2a*`-named on
 * the wire.
 *
 * Thin delegator to the shared GatewayClientContext's RPC transport — see
 * GatewayClientContext for connect()/close()/metadata handling.
 */
module.exports = class AiA2aClient {

    /**
     * @param {import('./GatewayClientContext.js')} context
     */
    constructor(context) {
        this._ctx = context;
    }

    // ─── A2A: connections ─────────────────────────────────────────────────────
    async a2aAddConnection(connection) { return this._ctx.rpc.a2aAddConnection(connection); }
    async a2aGetConnection(name) { return this._ctx.rpc.a2aGetConnection(name); }
    async a2aUpdateConnection(connection) { return this._ctx.rpc.a2aUpdateConnection(connection); }
    async a2aRemoveConnection(name) { return this._ctx.rpc.a2aRemoveConnection(name); }
    async a2aListConnectionNames() { return this._ctx.rpc.a2aListConnectionNames(); }
    async a2aSearchConnections(opts = {}) { return this._ctx.rpc.a2aSearchConnections(opts); }
    async a2aListTransportNames() { return this._ctx.rpc.a2aListTransportNames(); }

    // ─── A2A: agents ──────────────────────────────────────────────────────────
    async a2aRegister(connectionName, config) { return this._ctx.rpc.a2aRegister(connectionName, config); }
    async a2aUnregister(agentName) { return this._ctx.rpc.a2aUnregister(agentName); }
    async a2aRefreshConnection(connectionName) { return this._ctx.rpc.a2aRefreshConnection(connectionName); }
    /** Agent server → registry publication (see AiGateway.a2aPublishAgents). */
    async a2aPublishAgents(connectionName, update = {}) { return this._ctx.rpc.a2aPublishAgents(connectionName, update); }
    async a2aListCards(opts = {}) { return this._ctx.rpc.a2aListCards(opts); }
    async a2aGetCard(agentName) { return this._ctx.rpc.a2aGetCard(agentName); }
    async a2aWelcome(agentName, skill, data = {}) { return this._ctx.rpc.a2aWelcome(agentName, skill, data); }
    async a2aSearchCards(opts = {}) { return this._ctx.rpc.a2aSearchCards(opts); }
    async a2aSearchSkills(opts = {}) { return this._ctx.rpc.a2aSearchSkills(opts); }

    // ─── A2A: tasks ───────────────────────────────────────────────────────────
    /**
     * Sends a task injecting client context into message metadata.
     */
    async a2aSendTask(agentName, payload) {
        return this._ctx.rpc.a2aSendTask(agentName, this._ctx.injectMetadata(payload));
    }
    async a2aGetTask(agentName, taskId) { return this._ctx.rpc.a2aGetTask(agentName, taskId); }
    async a2aCancelTask(agentName, taskId) { return this._ctx.rpc.a2aCancelTask(agentName, taskId); }
    /**
     * Replies to a paused task injecting client context into message metadata.
     */
    async a2aReplyTask(agentName, taskId, payload) {
        return this._ctx.rpc.a2aReplyTask(agentName, taskId, this._ctx.injectMetadata(payload));
    }
    async a2aFailTask(agentName, taskId, message) { return this._ctx.rpc.a2aFailTask(agentName, taskId, message); }
    async a2aDeleteTask(agentName, taskId) { return this._ctx.rpc.a2aDeleteTask(agentName, taskId); }
    /**
     * @param {string} taskId
     * @param {string} toolName
     * @param {object} [args={}]
     * @param {object} [rolesMetadata] - { roles, username } to authorize this call against,
     *                                   instead of this connection's own identity — only
     *                                   honored server-side for trusted service connections
     *                                   (e.g. this GatewayClient used by an AgentServer relaying
     *                                   a task).
     */
    async a2aCallTool(taskId, toolName, args = {}, rolesMetadata) { return this._ctx.rpc.a2aCallTool(taskId, toolName, args, rolesMetadata); }
    async a2aDelegateTask(opts, rolesMetadata) { return this._ctx.rpc.a2aDelegateTask(opts, rolesMetadata); }
    /**
     * @param {string} taskId
     * @param {object} request
     * @param {object} [opts={}]
     * @param {object} [rolesMetadata] - { roles, username } to authorize/attribute this call
     *                                   against, instead of this connection's own identity —
     *                                   see a2aCallTool above.
     */
    async a2aSend(taskId, request, opts = {}, rolesMetadata) { return this._ctx.rpc.a2aSend(taskId, request, opts, rolesMetadata); }

    // ─── A2A: trace ───────────────────────────────────────────────────────────
    async a2aGetTrace(taskId) { return this._ctx.rpc.a2aGetTrace(taskId); }
    async a2aGetTraceComplete(taskId) { return this._ctx.rpc.a2aGetTraceComplete(taskId); }
    async a2aDeleteTrace(taskId) { return this._ctx.rpc.a2aDeleteTrace(taskId); }

    // ─── A2A: authorization ───────────────────────────────────────────────────
    async a2aLoadAuthorization(config) { return this._ctx.rpc.a2aLoadAuthorization(config); }
    async a2aAddRole(name, opts = {}) { return this._ctx.rpc.a2aAddRole(name, opts); }
    async a2aListRoles() { return this._ctx.rpc.a2aListRoles(); }
    async a2aGetRole(roleName) { return this._ctx.rpc.a2aGetRole(roleName); }
    async a2aUpdateRole(roleDef) { return this._ctx.rpc.a2aUpdateRole(roleDef); }
    async a2aDeleteRole(roleName) { return this._ctx.rpc.a2aDeleteRole(roleName); }
    async a2aSearchRoles(opts = {}) { return this._ctx.rpc.a2aSearchRoles(opts); }
    async a2aAddPermission(name, opts = {}) { return this._ctx.rpc.a2aAddPermission(name, opts); }
    async a2aListPermissions() { return this._ctx.rpc.a2aListPermissions(); }
    async a2aGetPermission(permissionName) { return this._ctx.rpc.a2aGetPermission(permissionName); }
    async a2aUpdatePermission(permDef) { return this._ctx.rpc.a2aUpdatePermission(permDef); }
    async a2aDeletePermission(permissionName) { return this._ctx.rpc.a2aDeletePermission(permissionName); }
    async a2aSearchPermissions(opts = {}) { return this._ctx.rpc.a2aSearchPermissions(opts); }
    /**
     * @param {string} toolName
     * @param {object} [rolesMetadata] - { roles, username }.
     */
    async a2aIsToolAllowed(toolName, rolesMetadata) { return this._ctx.rpc.a2aIsToolAllowed(toolName, rolesMetadata); }
    /** A tool by its registered name, as the task's caller sees it through its tool transformation. */
    async a2aGetTool(toolName, rolesMetadata) { return this._ctx.rpc.a2aGetTool(toolName, rolesMetadata); }
    async a2aIsSkillAllowed(skillName, rolesMetadata) { return this._ctx.rpc.a2aIsSkillAllowed(skillName, rolesMetadata); }
    async a2aListToolsForRole(role) { return this._ctx.rpc.a2aListToolsForRole(role); }
    async a2aListSkillsForRole(role) { return this._ctx.rpc.a2aListSkillsForRole(role); }
    async a2aListResourcesForRole(role) { return this._ctx.rpc.a2aListResourcesForRole(role); }
    async a2aListPromptsForRole(role) { return this._ctx.rpc.a2aListPromptsForRole(role); }

    // ─── A2A: approvals ───────────────────────────────────────────────────────
    async a2aGetPendingApprovals(approvedBy) { return this._ctx.rpc.a2aGetPendingApprovals(approvedBy); }
    async a2aGetApproval(approvalId) { return this._ctx.rpc.a2aGetApproval(approvalId); }
    async a2aApproveTask(approvalId, reviewedBy, note) { return this._ctx.rpc.a2aApproveTask(approvalId, reviewedBy, note); }
    async a2aRejectTask(approvalId, reviewedBy, note) { return this._ctx.rpc.a2aRejectTask(approvalId, reviewedBy, note); }
};
