// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');
const UpstreamError = require('../../../application/helper/UpstreamError.js');

/**
 * AiGatewayClientHttp — HTTP client for AiGatewayHttpAdapter.
 * Mirrors all AiGateway endpoints 1:1.
 *
 * Usage:
 *   const client = new AiGatewayClientHttp({ url: 'http://localhost:3000', pathPrefix: '/api' });
 *   await client.mcpAddConnection({ name: 'billing', transport: 'http', implements: ['tools'], url: '...' });
 *   await client.a2aSendTask('myAgent', { message: { ... } });
 */
module.exports = class AiGatewayClientHttp {

  /**
   * @param {object} opts
   * @param {string} opts.url         - Base URL of the AiGatewayHttpAdapter. e.g. 'http://localhost:3000'
   * @param {string} [opts.pathPrefix=''] - Optional path prefix. e.g. '/api/v1'
   */
  constructor({ url, pathPrefix = '', timeout = 120000 }) {
    this._timeout = timeout;
    const prefix = (pathPrefix || '').replace(/\/+$/, '');
    this._base   = (url || '').replace(/\/+$/, '') + prefix;
  }

  // ─── MCP: connections ──────────────────────────────────────────────────────

  async mcpAddConnection(connection) {
    return await this._fetch('POST', `${this._base}/mcp/connections`, connection); }
  async mcpListConnectionNames() {
    return await this._fetch('GET', `${this._base}/mcp/connections`); }
  async mcpGetConnection(connectionName) {
    return await this._fetch('GET', `${this._base}/mcp/connections/${connectionName}`); }
  async mcpUpdateConnection(connectionName, connection) {
    return await this._fetch('PUT', `${this._base}/mcp/connections/${connectionName}`, connection); }
  async mcpRemoveConnection(connectionName) {
    return await this._fetch('DELETE', `${this._base}/mcp/connections/${connectionName}`); }
  async mcpListTransportNames() {
    return await this._fetch('GET', `${this._base}/mcp/transports`); }
  async mcpRefreshConnection(connectionName, sessionId = null) {
    return await this._fetch('POST', `${this._base}/mcp/connections/${connectionName}/refresh`, sessionId ? { sessionId } : {}); }

  // ─── MCP: tools ───────────────────────────────────────────────────────────

  async mcpListTools(connectionName, opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/connections/${connectionName}/tools`, opts); }
  async mcpGetTool(toolName) {
    return await this._fetch('GET', `${this._base}/mcp/tools/${toolName}`); }
  // No trusted relay (rolesOverride) over plain HTTP: the tool as this connection's caller sees it.
  async a2aGetTool(toolName) {
    return await this._fetch('GET', `${this._base}/mcp/tools/${toolName}`); }
  async mcpCallTool(toolName, args = {}) {
    return await this._fetch('POST', `${this._base}/mcp/tools/${toolName}/call`, { arguments: args }); }
  async mcpSearchTools(opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/tools/search`, opts); }

  // ─── MCP: resources ───────────────────────────────────────────────────────

  async mcpListResources(connectionName, opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/connections/${connectionName}/resources`, opts); }
  async mcpReadResource(uri) {
    return await this._fetch('POST', `${this._base}/mcp/resources/read`, { uri }); }
  async mcpSearchResources(opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/resources/search`, opts); }

  // ─── MCP: prompts ─────────────────────────────────────────────────────────

  async mcpListPrompts(connectionName, opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/connections/${connectionName}/prompts`, opts); }
  async mcpGetPrompt(promptName, args = {}) {
    return await this._fetch('POST', `${this._base}/mcp/prompts/${promptName}/get`, { arguments: args }); }
  async mcpSearchPrompts(opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/prompts/search`, opts); }

  // ─── MCP: RestServer ──────────────────────────────────────────────────────

  async mcpRestServerRegisterService(config) {
    return await this._fetch('POST', `${this._base}/mcp/services`, config); }

  // ─── A2A: connections ─────────────────────────────────────────────────────

  async a2aAddConnection(connection) {
    return await this._fetch('POST', `${this._base}/a2a/connections`, connection); }
  async a2aListConnectionNames() {
    return await this._fetch('GET', `${this._base}/a2a/connections`); }
  async a2aGetConnection(connectionName) {
    return await this._fetch('GET', `${this._base}/a2a/connections/${connectionName}`); }
  async a2aUpdateConnection(connectionName, connection) {
    return await this._fetch('PUT', `${this._base}/a2a/connections/${connectionName}`, connection); }
  async a2aRemoveConnection(connectionName) {
    return await this._fetch('DELETE', `${this._base}/a2a/connections/${connectionName}`); }
  async a2aListTransportNames() {
    return await this._fetch('GET', `${this._base}/a2a/transports`); }

  // ─── A2A: agents ──────────────────────────────────────────────────────────

  async a2aRegister(connectionName, doc) {
    return await this._fetch('POST', `${this._base}/a2a/connections/${connectionName}/agents/register`, doc); }
  async a2aUnregister(agentName) {
    return await this._fetch('DELETE', `${this._base}/a2a/agents/${encodeURIComponent(agentName)}`); }
  async a2aRefreshConnection(connectionName) {
    return await this._fetch('POST', `${this._base}/a2a/connections/${encodeURIComponent(connectionName)}/refresh`); }
  async a2aPublishAgents(connectionName, update = {}) {
    return await this._fetch('POST', `${this._base}/a2a/agents/publish`, { ...update, connectionName }); }
  async a2aListCards(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/agents`, opts); }
  async a2aGetCard(agentName) {
    return await this._fetch('GET', `${this._base}/a2a/agents/${agentName}`); }
  async a2aWelcome(agentName, skill, data = {}) {
    return await this._fetch('POST', `${this._base}/a2a/agents/${agentName}/welcome`, { skill, data }); }
  async a2aSearchCards(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/agents/search`, opts); }
  async a2aSearchSkills(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/skills/search`, opts); }

  // ─── A2A: tasks ───────────────────────────────────────────────────────────

  async a2aSendTask(agentName, payload) {
    return await this._fetch('POST', `${this._base}/a2a/${agentName}/tasks/send`, payload); }
  async a2aGetTask(agentName, taskId) {
    return await this._fetch('GET', `${this._base}/a2a/${agentName}/tasks/${taskId}`); }
  async a2aCancelTask(agentName, taskId) {
    return await this._fetch('POST', `${this._base}/a2a/${agentName}/tasks/${taskId}/cancel`); }
  async a2aDeleteTask(agentName, taskId) {
    return await this._fetch('DELETE', `${this._base}/a2a/${agentName}/tasks/${taskId}`); }
  async a2aReplyTask(agentName, taskId, payload) {
    return await this._fetch('POST', `${this._base}/a2a/${agentName}/tasks/${taskId}/reply`, payload); }
  async a2aFailTask(agentName, taskId, message) {
    return await this._fetch('POST', `${this._base}/a2a/${agentName}/tasks/${taskId}/fail`, { message }); }

  // ─── A2A: trace ───────────────────────────────────────────────────────────

  async a2aGetTrace(taskId) {
    return await this._fetch('GET', `${this._base}/a2a/tasks/${taskId}/trace`); }
  async a2aGetTraceComplete(taskId) {
    return await this._fetch('GET', `${this._base}/a2a/tasks/${taskId}/trace-complete`); }
  async a2aDeleteTrace(taskId) {
    return await this._fetch('DELETE', `${this._base}/a2a/tasks/${taskId}/trace`); }

  // ─── A2A: authorization ───────────────────────────────────────────────────

  async a2aLoadAuthorization(config) {
    return await this._fetch('POST', `${this._base}/a2a/authorization/load`, config); }

  async a2aAddRole(name, { extends: ext, permissions } = {}) {
    return await this._fetch('POST', `${this._base}/a2a/authorization/roles`, { name, extends: ext, permissions }); }
  async a2aListRoles() {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles`); }
  async a2aGetRole(roleName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles/${roleName}`); }
  async a2aUpdateRole(roleDef) {
    return await this._fetch('PUT', `${this._base}/a2a/authorization/roles/${roleDef.name}`, roleDef); }
  async a2aDeleteRole(roleName) {
    return await this._fetch('DELETE', `${this._base}/a2a/authorization/roles/${roleName}`); }

  async a2aAddPermission(name, permission = {}) {
    return await this._fetch('POST', `${this._base}/a2a/authorization/permissions`, { ...permission, name }); }
  async a2aListPermissions() {
    return await this._fetch('GET', `${this._base}/a2a/authorization/permissions`); }
  async a2aGetPermission(permissionName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/permissions/${permissionName}`); }
  async a2aUpdatePermission(permDef) {
    return await this._fetch('PUT', `${this._base}/a2a/authorization/permissions/${permDef.name}`, permDef); }
  async a2aDeletePermission(permissionName) {
    return await this._fetch('DELETE', `${this._base}/a2a/authorization/permissions/${permissionName}`); }

  async a2aIsToolAllowed(toolName, roles) {
    return await this._fetchGet(`${this._base}/a2a/authorization/check/tool/${toolName}`, { roles }); }
  async a2aIsSkillAllowed(skillName, roles) {
    return await this._fetchGet(`${this._base}/a2a/authorization/check/skill/${skillName}`, { roles }); }

  async a2aListToolsForRole(roleName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles/${roleName}/tools`); }
  async a2aListSkillsForRole(roleName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles/${roleName}/skills`); }
  async a2aListResourcesForRole(roleName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles/${roleName}/resources`); }
  async a2aListPromptsForRole(roleName) {
    return await this._fetch('GET', `${this._base}/a2a/authorization/roles/${roleName}/prompts`); }

  // ─── A2A: approval gate ───────────────────────────────────────────────────

  async a2aGetPendingApprovals(approvedBy) {
    return await this._fetchGet(`${this._base}/a2a/approvals`, { approvedBy }); }
  async a2aGetApproval(approvalId) {
    return await this._fetch('GET', `${this._base}/a2a/approvals/${approvalId}`); }
  async a2aApproveTask(approvalId, reviewedBy, reviewNote = '') {
    return await this._fetch('POST', `${this._base}/a2a/approvals/${approvalId}/approve`, { reviewedBy, reviewNote }); }
  async a2aRejectTask(approvalId, reviewedBy, reviewNote = '') {
    return await this._fetch('POST', `${this._base}/a2a/approvals/${approvalId}/reject`, { reviewedBy, reviewNote }); }

  // ─── A2A: conversations ───────────────────────────────────────────────────

  async a2aCreateConversation(username, agentName, skill, code) {
    return await this._fetch('POST', `${this._base}/a2a/conversations`, { username, agentName, skill, code }); }
  async a2aGetConversation(id) {
    return await this._fetch('GET', `${this._base}/a2a/conversations/${id}`); }
  async a2aGetConversationByCode(code) {
    return await this._fetch('GET', `${this._base}/a2a/conversations/code/${code}`); }
  async a2aInsertExchange(exchange) {
    return await this._fetch('POST', `${this._base}/a2a/conversations/exchanges`, exchange); }
  async a2aGetExchange(exchangeId) {
    return await this._fetch('GET', `${this._base}/a2a/conversations/exchanges/${exchangeId}`); }
  async a2aRemoveExchange(exchangeId) {
    return await this._fetch('DELETE', `${this._base}/a2a/conversations/exchanges/${encodeURIComponent(exchangeId)}`); }
  async a2aRemoveConversation(id) {
    return await this._fetch('DELETE', `${this._base}/a2a/conversations/${encodeURIComponent(id)}`); }
  async a2aSearchConversations(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/conversations/search`, opts); }
  async a2aSearchExchanges(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/conversations/exchanges/search`, opts); }
  async a2aSaveExchangeTrace({ exchangeId, conversationId, taskId, trace }) {
    return await this._fetch('POST', `${this._base}/a2a/conversations/exchanges/${encodeURIComponent(exchangeId)}/trace`, { conversationId, taskId, trace }); }
  async a2aGetExchangeTrace(exchangeId) {
    return await this._fetch('GET', `${this._base}/a2a/conversations/exchanges/${encodeURIComponent(exchangeId)}/trace`); }
  async a2aListExchangeTracesByConversationId(conversationId) {
    return await this._fetch('GET', `${this._base}/a2a/conversations/${encodeURIComponent(conversationId)}/traces`); }
  async a2aListExchangeTracesByTaskId(taskId) {
    return await this._fetch('GET', `${this._base}/a2a/tasks/${encodeURIComponent(taskId)}/exchange-traces`); }
  async a2aRemoveExchangeTrace(exchangeId) {
    return await this._fetch('DELETE', `${this._base}/a2a/conversations/exchanges/${encodeURIComponent(exchangeId)}/trace`); }

  // ─── MCP: save ────────────────────────────────────────────────────────────

  async mcpSaveTool(tool) {
    return await this._fetch('PUT', `${this._base}/mcp/tools/${encodeURIComponent(tool.name)}`, tool); }
  async mcpSaveResource(resource) {
    return await this._fetch('PUT', `${this._base}/mcp/resources/${encodeURIComponent(resource.uri)}`, resource); }
  async mcpSavePrompt(prompt) {
    return await this._fetch('PUT', `${this._base}/mcp/prompts/${encodeURIComponent(prompt.name)}`, prompt); }

  // ─── MCP: connections search ───────────────────────────────────────────────

  async mcpSearchConnections(opts = {}) {
    return await this._fetchGet(`${this._base}/mcp/connections/search`, opts); }

  // ─── A2A: connections search ───────────────────────────────────────────────

  async a2aSearchConnections(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/connections/search`, opts); }

  // ─── A2A: authorization search ────────────────────────────────────────────

  async a2aSearchRoles(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/authorization/roles/search`, opts); }
  async a2aSearchPermissions(opts = {}) {
    return await this._fetchGet(`${this._base}/a2a/authorization/permissions/search`, opts); }

  // ─── A2A: conversations — update exchange ────────────────────────────────

  async a2aUpdateExchange(exchangeId, patch) {
    return await this._fetch('PUT', `${this._base}/a2a/conversations/exchanges/${encodeURIComponent(exchangeId)}`, patch); }

  // ─── LLM ──────────────────────────────────────────────────────────────────

  async llmCall(request) {
    return await this._fetch('POST', `${this._base}/llm/call`, request); }

  // ─── Sessions ────────────────────────────────────────────────────────────────

  async listSessions(filters = {}) {
    return await this._fetchGet(`${this._base}/sessions`, filters); }
  async cleanOrphanSessions() {
    return await this._fetch('POST', `${this._base}/sessions/clean-orphans`); }
  async getSession(sessionId) {
    return await this._fetch('GET', `${this._base}/sessions/${sessionId}`); }
  async deleteSession(sessionId) {
    return await this._fetch('DELETE', `${this._base}/sessions/${sessionId}`); }

  // ─── Internal ─────────────────────────────────────────────────────────────


  async _fetchGet(url, params = {}) {
    const clean = this._clean(params);
    const qs    = Object.keys(clean).length
      ? '?' + new URLSearchParams(clean).toString()
      : '';
    return this._fetch('GET', `${url}${qs}`);
  }

  async getUserInfo() {
    return this._fetch('GET', `${this._base}/me`);
  }

  // Retries up to twice (3 attempts total) on network errors/5xx — e.g. the
  // AiGateway pod restarting/being evicted mid-request. 4xx application
  // errors (bad params, not found) are not retried.
  async _fetch(method, url, body) {
    const creates = method === 'POST' && /\/(call|tasks\/send|reply)$/.test(url) && !url.endsWith('/llm/call'); // a tool or a new task: sent twice = done twice
    return withRetry(() => this._fetchOnce(method, url, body), { retries: 2, isRetryable: creates ? isUndeliveredError : isTransientError });
  }

  async _fetchOnce(method, url, body) {
    const init = { method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(this._timeout) };
    if (body !== undefined && method !== 'GET') init.body = JSON.stringify(body);
    const res = await fetch(url, init);
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      // UpstreamError body (e.g. 401 from the backend): rebuilt as such, so the
      // caller gets httpStatus/code/upstream/content/headers like over RPC.
      const upstreamErr = UpstreamError.fromResponseBody(err, res.status);
      if (upstreamErr) {
        upstreamErr.status = res.status;
        const wwwAuthenticate = res.headers?.get?.('www-authenticate');
        if (wwwAuthenticate && !upstreamErr.upstream.wwwAuthenticate) upstreamErr.upstream.wwwAuthenticate = wwwAuthenticate;
        throw upstreamErr;
      }
      const e = new Error(err.error || `HTTP ${res.status}`);
      e.status = res.status;
      e.httpStatus = res.status;
      if (err.code) e.code = err.code;
      throw e;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  _clean(opts) {
    return Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
  }
};