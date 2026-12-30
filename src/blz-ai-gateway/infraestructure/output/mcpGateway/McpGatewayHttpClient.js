// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const axios = require('axios');
const UpstreamError = require('../../../application/helper/UpstreamError.js');
const { wrapAxiosWithRetry, isRepeatableRequestError } = require('../../../../shared/RetryPolicy.js');

/**
 * McpGatewayHttpClient — HTTP client for McpGatewayHttpAdapter.
 * Mirrors all endpoints exposed by McpGatewayHttpAdapter 1:1.
 *
 * Usage:
 *   const client = new McpGatewayHttpClient({ url: 'http://localhost:4000', pathPrefix: '/mcp' });
 *
 *   await client.addConnection({ name: 'billing', transport: 'http', implements: ['tools'], url: '...' });
 *   const { tools } = await client.listTools('billing');
 *   const result = await client.callTool('billing__getInvoice', { id: '123' });
 */
module.exports = class McpGatewayHttpClient {

  /**
   * @param {object} opts
   * @param {string} opts.url             - Base URL. e.g. 'http://localhost:4000'
   * @param {string} [opts.pathPrefix=''] - Optional path prefix. e.g. '/mcp'
   */
  constructor({ url, pathPrefix = '' }) {
    const prefix = (pathPrefix || '').replace(/\/+$/, '');
    this._base   = (url || '').replace(/\/+$/, '') + prefix;
    // Retries up to twice (3 attempts total) on network errors/5xx — e.g. the
    // target mcp-gateway peer restarting mid-request. 4xx application errors
    // are not retried.
    this._client = wrapAxiosWithRetry(axios.create({ timeout: 120000 }), { retries: 2, isRetryable: isRepeatableRequestError });
  }

  // ─── Connections ───────────────────────────────────────────────────────────

  /**
   * POST /connections
   * Adds a new MCP connection and registers its capabilities.
   * @param {object} connection - Connection config. name, transport, and implements are required.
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
   * Updates an existing connection and re-registers its capabilities.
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

  /**
   * GET /transports
   * @returns {Promise<string[]>} Transport type names.
   */
  async listTransportNames() {
    const res = await this._client.get(`${this._base}/transports`);
    return res.data.transports || [];
  }

  /**
   * GET /status/{connectionName}
   * @param {string} connectionName
   */
  async getStatus(connectionName) {
    return (await this._client.get(`${this._base}/status/${connectionName}`)).data;
  }

  // ─── Tools ─────────────────────────────────────────────────────────────────

  /**
   * GET /connections/{connectionName}/tools
   * Lists tools from McpRepository filtered by connection, with cursor-based pagination.
   * @param {string} connectionName - Required.
   * @param {object} [opts]
   * @param {string} [opts.cursor]
   * @returns {Promise<{ tools: object[], nextCursor?: string }>}
   */
  async listTools(connectionName, opts = {}) {
    return (await this._client.get(`${this._base}/connections/${connectionName}/tools`, { params: this._clean(opts) })).data;
  }

  /**
   * GET /tools/{toolName}
   * @param {string} toolName - Tool name, including prefix if applicable.
   * @returns {Promise<object|null>}
   */
  async getTool(toolName) {
    return (await this._client.get(`${this._base}/tools/${toolName}`)).data;
  }

  /**
   * POST /tools/{toolName}/call
   * Input is validated against the tool's inputSchema before execution.
   * @param {string} toolName  - Tool name, including prefix if applicable.
   * @param {object} [args={}]
   * @returns {Promise<{ content: object[], isError: boolean }>}
   */
  async callTool(toolName, args = {}) {
    try {
      return (await this._client.post(`${this._base}/tools/${toolName}/call`, { arguments: args })).data;
    } catch (err) {
      // McpGatewayHttpAdapter answers an upstream HTTP error with its status +
      // UpstreamError body — rebuild it so the caller can react (e.g. a 401).
      const upstreamErr = UpstreamError.fromResponseBody(err.response?.data, err.response?.status);
      if (upstreamErr) throw upstreamErr;
      throw err;
    }
  }

  /**
   * GET /tools/search
   * Offset-based search over registered MCP tools.
   * @param {object} [opts]
   * @param {string} [opts.connection]
   * @param {string} [opts.name]
   * @param {string} [opts.description]
   * @param {string[]} [opts.tags]
   * @param {number} [opts.limit]
   * @param {number} [opts.offset]
   * @param {string} [opts.view]
   * @returns {Promise<{ tools: object[], total: number, limit: number, offset: number }>}
   */
  async searchTools(opts = {}) {
    return (await this._client.get(`${this._base}/tools/search`, { params: this._clean(opts) })).data;
  }

  // ─── Resources ─────────────────────────────────────────────────────────────

  /**
   * GET /connections/{connectionName}/resources
   * Lists resources from McpRepository filtered by connection, with cursor-based pagination.
   * @param {string} connectionName - Required.
   * @param {object} [opts]
   * @param {string} [opts.cursor]
   * @returns {Promise<{ resources: object[], nextCursor?: string }>}
   */
  async listResources(connectionName, opts = {}) {
    return (await this._client.get(`${this._base}/connections/${connectionName}/resources`, { params: this._clean(opts) })).data;
  }

  /**
   * POST /resources/read
   * @param {string} uri - Resource URI.
   * @returns {Promise<{ contents: object[] }>}
   */
  async readResource(uri) {
    return (await this._client.post(`${this._base}/resources/read`, { uri })).data;
  }

  /**
   * GET /resources/templates/{connectionName}
   * @param {string} connectionName
   */
  async listResourceTemplates(connectionName) {
    return (await this._client.get(`${this._base}/resources/templates/${connectionName}`)).data;
  }

  /**
   * POST /resources/subscribe/{connectionName}
   * @param {string} connectionName
   * @param {string} uri
   */
  async subscribeResource(connectionName, uri) {
    return (await this._client.post(`${this._base}/resources/subscribe/${connectionName}`, { uri })).data;
  }

  /**
   * DELETE /resources/subscribe/{connectionName}
   * @param {string} connectionName
   * @param {string} uri
   */
  async unsubscribeResource(connectionName, uri) {
    return (await this._client.delete(`${this._base}/resources/subscribe/${connectionName}`, { data: { uri } })).data;
  }

  /**
   * GET /resources/search
   * Offset-based search over registered MCP resources.
   * @param {object} [opts] - Same filters as searchTools.
   * @returns {Promise<{ resources: object[], total: number, limit: number, offset: number }>}
   */
  async searchResources(opts = {}) {
    return (await this._client.get(`${this._base}/resources/search`, { params: this._clean(opts) })).data;
  }

  // ─── Prompts ───────────────────────────────────────────────────────────────

  /**
   * GET /connections/{connectionName}/prompts
   * Lists prompts from McpRepository filtered by connection, with cursor-based pagination.
   * @param {string} connectionName - Required.
   * @param {object} [opts]
   * @param {string} [opts.cursor]
   * @returns {Promise<{ prompts: object[], nextCursor?: string }>}
   */
  async listPrompts(connectionName, opts = {}) {
    return (await this._client.get(`${this._base}/connections/${connectionName}/prompts`, { params: this._clean(opts) })).data;
  }

  /**
   * POST /prompts/{promptName}/get
   * @param {string} promptName
   * @param {object} [args={}] - Arguments to inject into the prompt template.
   * @returns {Promise<{ description?: string, messages: object[] }>}
   */
  async getPrompt(promptName, args = {}) {
    return (await this._client.post(`${this._base}/prompts/${promptName}/get`, { arguments: args })).data;
  }

  /**
   * GET /prompts/search
   * Offset-based search over registered MCP prompts.
   * @param {object} [opts] - Same filters as searchTools.
   * @returns {Promise<{ prompts: object[], total: number, limit: number, offset: number }>}
   */
  async searchPrompts(opts = {}) {
    return (await this._client.get(`${this._base}/prompts/search`, { params: this._clean(opts) })).data;
  }

  // ─── Misc ──────────────────────────────────────────────────────────────────

  /**
   * POST /log/{connectionName}
   * @param {string} connectionName
   * @param {string} level
   */
  async setLogLevel(connectionName, level) {
    return (await this._client.post(`${this._base}/log/${connectionName}`, { level })).data;
  }

  /**
   * POST /complete/{connectionName}
   * @param {string} connectionName
   * @param {object} ref
   * @param {object} argument
   */
  async complete(connectionName, ref, argument) {
    return (await this._client.post(`${this._base}/complete/${connectionName}`, { ref, argument })).data;
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  _clean(opts) {
    return Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
  }
};