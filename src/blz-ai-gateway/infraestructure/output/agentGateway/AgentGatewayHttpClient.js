// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const axios = require('axios');
const { wrapAxiosWithRetry, isRepeatableRequestError } = require('../../../../shared/RetryPolicy.js');

/**
 * AgentGatewayHttpClient — HTTP client for AgentGatewayHttpServer.
 * Mirrors all endpoints exposed by AgentGatewayHttpServer 1:1.
 *
 * Usage:
 *   const client = new AgentGatewayHttpClient({ url: 'http://localhost:4000', pathPrefix: '/a2a' });
 *
 *   await client.addConnection({ name: 'srv-1', transport: 'http', url: '...' });
 *   await client.register({ connection: 'srv-1', name: 'billing-agent' });
 *
 *   const card = await client.getCard('billing-agent');
 *   const task = await client.sendTask('billing-agent', payload);
 *   const result = await client.getTask('billing-agent', task.id);
 */
module.exports = class AgentGatewayHttpClient {

  /**
   * @param {object} opts
   * @param {string} opts.url             - Base URL. e.g. 'http://localhost:4000'
   * @param {string} [opts.pathPrefix=''] - Optional path prefix. e.g. '/a2a'
   */
  constructor({ url, pathPrefix = '' }) {
    const prefix = (pathPrefix || '').replace(/\/+$/, '');
    this._base   = (url || '').replace(/\/+$/, '') + prefix;
    // Retries up to twice (3 attempts total) on network errors/5xx — e.g. the
    // target ai-gateway's federated peer restarting mid-request. 4xx
    // application errors are not retried.
    this._client = wrapAxiosWithRetry(axios.create({ timeout: 120000 }), { retries: 2, isRetryable: isRepeatableRequestError });
  }

  // ─── Connections ───────────────────────────────────────────────────────────

  /**
   * POST /connections
   * @param {object} connection - Connection config. name and transport are required.
   */
  async addConnection(connection) {
    return (await this._client.post(`${this._base}/connections`, connection)).data;
  }

  /**
   * GET /connections
   * @returns {Promise<string[]>} Connection names.
   */
  async listConnectionNames() {
    const res = await this._client.get(`${this._base}/connections`);
    return res.data.connections || [];
  }

  /**
   * GET /connections/{connectionName}
   * @param {string} connectionName
   * @returns {Promise<object|null>}
   */
  async getConnection(connectionName) {
    return (await this._client.get(`${this._base}/connections/${connectionName}`)).data;
  }

  /**
   * PUT /connections/{connectionName}
   * Only provided fields are overwritten — other fields are preserved.
   * @param {object} connection - Connection config with updated values. name must match an existing connection.
   */
  async updateConnection(connection) {
    return (await this._client.put(`${this._base}/connections/${connection.name}`, connection)).data;
  }

  /**
   * DELETE /connections/{connectionName}
   * @param {string} connectionName
   */
  async removeConnection(connectionName) {
    return (await this._client.delete(`${this._base}/connections/${connectionName}`)).data;
  }

  // ─── Agents ────────────────────────────────────────────────────────────────

  /**
   * POST /agents/register
   * Fetches the AgentCard from the connection server, applies overrides,
   * and persists the agent in AgentRepository.
   * @param {object} doc - { connection, name, overrides?, config? }
   */
  async register(doc) {
    return (await this._client.post(`${this._base}/agents/register`, doc)).data;
  }

  /**
   * GET /agents
   * Lists registered agent cards with cursor-based pagination.
   * opts.connection is required.
   * @param {object} opts
   * @param {string} opts.connection
   * @param {string} [opts.cursor]
   * @param {number} [opts.limit]
   * @returns {Promise<{ cards: object[], nextCursor: string|null }>}
   */
  async listCards(opts = {}) {
    return (await this._client.get(`${this._base}/agents`, { params: this._clean(opts) })).data;
  }

  /**
   * GET /agents/{agentName}
   * @param {string} agentName
   * @returns {Promise<object>} AgentCard
   */
  async getCard(agentName) {
    return (await this._client.get(`${this._base}/agents/${agentName}`)).data;
  }

  /**
   * POST /agents/{agentName}/welcome
   * @param {string} agentName
   * @param {string} skill
   * @param {object} [data={}] - Variables to inject into the welcome template.
   * @returns {Promise<string>} Rendered welcome message.
   */
  async welcome(agentName, skill, data = {}) {
    const res = await this._client.post(`${this._base}/agents/${agentName}/welcome`, { skill, data });
    return res.data.welcome || '';
  }

  /**
   * GET /agents/search
   * Offset-based search over agent cards.
   * @param {object} [opts]
   * @param {string} [opts.connection]
   * @param {string} [opts.name]
   * @param {string} [opts.description]
   * @param {string} [opts.skill]
   * @param {number} [opts.limit]
   * @param {number} [opts.offset]
   * @param {string} [opts.view]
   * @returns {Promise<{ cards: object[], total: number, limit: number, offset: number }>}
   */
  async searchCards(opts = {}) {
    return (await this._client.get(`${this._base}/agents/search`, { params: this._clean(opts) })).data;
  }

  /**
   * GET /skills/search
   * Offset-based search over skills across all registered agents.
   * @param {object} [opts]
   * @param {string} [opts.connection]
   * @param {string} [opts.cardName]
   * @param {string} [opts.cardDescription]
   * @param {string} [opts.id]
   * @param {string} [opts.name]
   * @param {string} [opts.description]
   * @param {number} [opts.limit]
   * @param {number} [opts.offset]
   * @param {string} [opts.view]
   * @returns {Promise<{ skills: object[], total: number, limit: number, offset: number }>}
   */
  async searchSkills(opts = {}) {
    return (await this._client.get(`${this._base}/skills/search`, { params: this._clean(opts) })).data;
  }

  // ─── Tasks ─────────────────────────────────────────────────────────────────

  /**
   * POST /{agentName}/tasks/send
   * @param {string} agentName
   * @param {object} payload - A2A TaskSendParams { id?, message }
   * @returns {Promise<object>} Task (state: submitted)
   */
  async sendTask(agentName, payload) {
    return (await this._client.post(`${this._base}/${agentName}/tasks/send`, payload)).data;
  }

  /**
   * GET /{agentName}/tasks/{taskId}
   * @param {string} agentName
   * @param {string} taskId
   * @returns {Promise<object>} Task
   */
  async getTask(agentName, taskId) {
    return (await this._client.get(`${this._base}/${agentName}/tasks/${taskId}`)).data;
  }

  /**
   * POST /{agentName}/tasks/{taskId}/cancel
   * @param {string} agentName
   * @param {string} taskId
   * @returns {Promise<object>} Task with state 'cancelled'.
   */
  async cancelTask(agentName, taskId) {
    return (await this._client.post(`${this._base}/${agentName}/tasks/${taskId}/cancel`)).data;
  }

  /**
   * DELETE /{agentName}/tasks/{taskId}
   * @param {string} agentName
   * @param {string} taskId
   * @returns {Promise<void>}
   */
  async deleteTask(agentName, taskId) {
    return (await this._client.delete(`${this._base}/${agentName}/tasks/${taskId}`)).data;
  }

  /**
   * POST /{agentName}/tasks/{taskId}/reply
   * Resumes a paused (input-required) task by sending a user reply.
   * @param {string} agentName
   * @param {string} taskId
   * @param {object} payload - { message: A2AMessage } with at least one text part.
   * @returns {Promise<object>} Task (state: working)
   */
  async replyTask(agentName, taskId, payload) {
    return (await this._client.post(`${this._base}/${agentName}/tasks/${taskId}/reply`, payload)).data;
  }

  /**
   * POST /{agentName}/tasks/{taskId}/fail
   * @param {string} agentName
   * @param {string} taskId
   * @param {string} errorMessage - Human-readable error description.
   * @returns {Promise<object>} Task with state 'failed'.
   */
  async failTask(agentName, taskId, errorMessage) {
    return (await this._client.post(`${this._base}/${agentName}/tasks/${taskId}/fail`, { message: errorMessage })).data;
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  _clean(opts) {
    return Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
  }
};