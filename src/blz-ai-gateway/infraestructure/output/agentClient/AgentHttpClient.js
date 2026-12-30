// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');

/**
 * AgentHttpClient — A2A protocol client over plain HTTP.
 *
 * Stateless — each method is an independent HTTP request.
 * No persistent connection is maintained.
 *
 * Usage:
 *   const client = new AgentHttpClient({ url: 'http://localhost:3001', pathPrefix: '/a2a' });
 *   const card   = await client.getCard('billing-agent');
 *   const task   = await client.sendTask({ message: { ... } });
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied to every individual request via AbortController.
 */
module.exports = class AgentHttpClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                 - Base server URL
   * @param {string} [opts.pathPrefix='']     - Optional path prefix
   * @param {object} [opts.headers={}]        - Headers sent with every request (e.g. Auth)
   * @param {number} [opts.timeout=120000]    - Request timeout in ms
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000 }) {
    const prefix      = (pathPrefix || '').replace(/\/+$/, '');
    this._base        = (url || '').replace(/\/+$/, '') + prefix;
    this._headers     = { 'Content-Type': 'application/json', ...headers };
    this._timeout     = timeout;
    this._connected   = true;   // HTTP is stateless — always "connected"
  }

  get isConnected() { return this._connected; }

  async connect() { this._connected = true; }
  async close()   { this._connected = false; }

  // ─── Agent management ──────────────────────────────────────────────────────

  async saveAgent(config) {
    return this._request('POST', '/agents/load', config);
  }

  async deleteAgent(agentName) {
    return this._request('DELETE', `/agents/${encodeURIComponent(agentName)}`);
  }

  async getAgent(agentName) {
    return this._request('GET', `/agents/${encodeURIComponent(agentName)}`);
  }

  // ─── Discovery ─────────────────────────────────────────────────────────────

  // A2A 1.0 path first; an agent server older than it only serves /agent.json.
  async getCard(agentName) {
    const base = `/${encodeURIComponent(agentName)}/.well-known`;
    try {
      return await this._request('GET', `${base}/agent-card.json`);
    } catch (err) {
      if (err.status !== 404) throw err;
      return this._request('GET', `${base}/agent.json`);
    }
  }

  // Catalog of every agent the server hosts — read by AgentGateway.refreshConnection().
  async listCards({ limit, offset } = {}) {
    const q = new URLSearchParams();
    if (limit !== undefined) q.set('limit', String(limit));
    if (offset !== undefined) q.set('offset', String(offset));
    return this._request('GET', `/agent-cards${q.toString() ? `?${q}` : ''}`);
  }

  async welcome(agentName, skill, data = {}) {
    const res = await this._request('POST', `/${encodeURIComponent(agentName)}/welcome`, { skill, data });
    return res?.welcome || res || '';
  }

  // ─── Task lifecycle ─────────────────────────────────────────────────────────

  async sendTask(payload) {
    return this._request('POST', '/tasks/send', payload);
  }

  async getTask(taskId) {
    return this._request('GET', `/tasks/${encodeURIComponent(taskId)}`);
  }

  async cancelTask(taskId) {
    return this._request('POST', `/tasks/${encodeURIComponent(taskId)}/cancel`);
  }

  async failTask(taskId, errorMessage) {
    return this._request('POST', `/tasks/${encodeURIComponent(taskId)}/fail`, { message: errorMessage });
  }

  async deleteTask(taskId) {
    return this._request('DELETE', `/tasks/${encodeURIComponent(taskId)}`);
  }

  async replyTask(taskId, payload) {
    return this._request('POST', `/tasks/${encodeURIComponent(taskId)}/reply`, payload);
  }

  // ─── Trace ─────────────────────────────────────────────────────────────────

  async getTrace(taskId) {
    return this._request('GET', `/tasks/${encodeURIComponent(taskId)}/trace`);
  }

  async deleteTrace(taskId) {
    return this._request('DELETE', `/tasks/${encodeURIComponent(taskId)}/trace`);
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  // Retries up to twice (3 attempts total) on network errors/5xx — e.g. the
  // agent server pod restarting mid-request. 4xx application errors are not
  // retried.
  async _request(method, path, body) {
    const creates = method === 'POST' && /^\/tasks\/(send|[^/]+\/reply)$/.test(path); // sent twice = done twice
    return withRetry(() => this._requestOnce(method, path, body), { retries: 2, isRetryable: creates ? isUndeliveredError : isTransientError });
  }

  async _requestOnce(method, path, body) {
    const ac  = new AbortController();
    const tid = setTimeout(() => ac.abort(), this._timeout);

    const init = {
      method,
      headers: this._headers,
      signal:  ac.signal
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    try {
      const res = await fetch(`${this._base}${path}`, init);

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`AgentHttpClient HTTP ${res.status} ${res.statusText}: ${method} ${path}${text ? ` — ${text}` : ''}`);
        err.status = res.status;
        throw err;
      }

      // 204 No Content — return null instead of trying to parse an empty body
      if (res.status === 204) return null;

      return await res.json();
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`AgentHttpClient request timeout (${this._timeout}ms): ${method} ${path}`);
      throw err;
    } finally {
      clearTimeout(tid); // after the whole answer is read
    }
  }
};
