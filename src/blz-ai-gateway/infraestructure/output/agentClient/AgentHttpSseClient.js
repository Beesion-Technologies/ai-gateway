// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const { EventSource } = require('eventsource');
const { withRetry, isTransientError, isUndeliveredError } = require('../../../../shared/RetryPolicy.js');

/** Sent twice = done twice: repeated only when they never arrived. */
const SIDE_EFFECTS = new Set(['tasks.send', 'tasks.reply']);

/**
 * AgentHttpSseClient — A2A protocol client over HTTP + Server-Sent Events (SSE).
 *
 * Maintains a persistent SSE channel to receive server-pushed events while
 * sending requests via POST (JSON-RPC). Suitable for servers that push
 * task status updates or streaming results over the SSE channel.
 *
 * Usage:
 *   const client = new AgentHttpSseClient({ url: 'http://localhost:3001' });
 *   await client.connect();
 *   const task = await client.sendTask({ message: { ... } });
 *   await client.close();
 *
 * Auth:
 *   Pass credentials in the `headers` constructor option — they are sent
 *   on both the SSE handshake and every POST request:
 *     { Authorization: 'Bearer xxx' }
 *     { Authorization: 'Basic ...' }
 *     { 'X-Api-Key': 'xxx' }
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied both to the connect handshake and to individual RPC calls.
 *   Per-call overrides are supported internally in _rpc().
 */
module.exports = class AgentHttpSseClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                 - Base server URL
   * @param {string} [opts.pathPrefix='']     - Optional path prefix
   * @param {object} [opts.headers={}]        - Auth headers (SSE handshake + POST requests)
   * @param {number} [opts.timeout=120000]    - Connect + default RPC timeout in ms
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000 }) {
    const prefix = (pathPrefix || '').replace(/\/+$/, '');
    this._base = (url || '').replace(/\/+$/, '') + prefix;
    this._headers = headers;
    this._timeout = timeout;
    this._es = null;       // EventSource (SSE channel)
    this._postUrl = null;       // POST endpoint assigned by the server on SSE open
    this._pending = new Map();  // id → { resolve, reject, timer }
    this._requestId = 0;
    this._connecting = null;       // in-flight connect promise (concurrency guard)
  }

  get isConnected() { return this._es !== null; }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._es) return;
    if (this._connecting) return this._connecting;

    this._connecting = this._doConnect().finally(() => {
      this._connecting = null;
    });

    return this._connecting;
  }

  async _doConnect() {
    await new Promise((resolve, reject) => {
      const sseUrl = `${this._base}/sse`;
      // const es     = new EventSource(sseUrl, { headers: this._headers });
      const sseHeaders = this._headers;
      const es = new EventSource(`${this._base}/sse`, {
        fetch: (input, init) => fetch(input, {
          ...init,
          headers: { ...init?.headers, ...sseHeaders }
        })
      });

      const tid = setTimeout(() => {
        es.close();
        reject(new Error(`AgentHttpSseClient connect timeout (${this._timeout}ms): ${sseUrl}`));
      }, this._timeout);

      // The server sends the POST endpoint URL as the first 'endpoint' event
      es.addEventListener('endpoint', (e) => {
        clearTimeout(tid);
        this._postUrl = e.data.startsWith('http') ? e.data : `${this._base}${e.data}`;
        this._es = es;
        resolve();
      });

      es.addEventListener('message', (e) => this._onSseMessage(e));

      es.onerror = (err) => {
        if (!this._es) {
          // Error before connect resolved — reject the handshake
          clearTimeout(tid);
          es.close();
          reject(new Error(`AgentHttpSseClient SSE error during connect: ${sseUrl}`));
        } else {
          // Error after connected — reject all pending calls
          this._onSseClose();
        }
      };
    });
  }

  async close() {
    if (!this._es) return;
    this._es.close();
    this._es = null;
    this._postUrl = null;
    // Reject any in-flight calls
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error('AgentHttpSseClient connection closed'));
    }
    this._pending.clear();
  }

  // ─── Agent management ──────────────────────────────────────────────────────

  async saveAgent(config) { return this._rpc('agents.saveAgent', { config }); }
  async deleteAgent(agentName) { return this._rpc('agents.deleteAgent', { agentName }); }
  async getAgent(agentName) { return this._rpc('agents.getAgent', { agentName }); }

  // ─── Discovery ─────────────────────────────────────────────────────────────

  async getCard(agentName) { return this._rpc('agents.getCard', { agentName }); }
  async listCards({ limit, offset } = {}) { return this._rpc('agents.listCards', { limit, offset }); }
  async welcome(agentName, skill, data = {}) {
    const r = await this._rpc('agents.welcome', { agentName, skill, data });
    return r?.welcome || r || '';
  }

  // ─── Task lifecycle ─────────────────────────────────────────────────────────

  async sendTask(payload) { return this._rpc('tasks.send', { payload }); }
  async getTask(taskId) { return this._rpc('tasks.get', { taskId }); }
  async cancelTask(taskId) { return this._rpc('tasks.cancel', { taskId }); }
  async failTask(taskId, errorMessage) { return this._rpc('tasks.fail', { taskId, errorMessage }); }
  async deleteTask(taskId) { return this._rpc('tasks.delete', { taskId }); }
  async replyTask(taskId, payload) { return this._rpc('tasks.reply', { taskId, payload }); }

  // ─── Trace ─────────────────────────────────────────────────────────────────

  async getTrace(taskId) { return this._rpc('tasks.getTrace', { taskId }); }
  async deleteTrace(taskId) { return this._rpc('tasks.deleteTrace', { taskId }); }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * Retries up to twice (3 attempts total) on a dropped/stale SSE session
   * (server restarted mid-call, or the client's sessionId outlived the
   * server-side session — AgentServerHttpSseAdapter's POST /rpc 400s with
   * "No active SSE session" in that race) or a raw network error —
   * reconnecting before each retry. Application errors are not retried.
   */
  async _rpc(method, params = {}, timeout) {
    return withRetry(
      () => this._rpcOnce(method, params, timeout),
      { retries: 2, isRetryable: SIDE_EFFECTS.has(method) ? isUndeliveredError : isTransientError, beforeRetry: (err) => this._reconnect(err) }
    );
  }

  /**
   * Opens the channel again, unless a retry of another call already did: the channel is shared, and closing
   * it because of one call's HTTP error would lose the answers the others are waiting for.
   */
  async _reconnect(err) {
    if (this._es && (/HTTP 5\d\d/.test(err?.message || '') || (err?.postUrl && err.postUrl !== this._postUrl))) return;
    if (this._es) this._onSseClose();
    await this.connect();
  }

  async _rpcOnce(method, params = {}, timeout) {
    if (!this._es) await this.connect();

    return new Promise(async (resolve, reject) => {
      if (!this._postUrl) return reject(new Error('AgentHttpSseClient not connected'));
      const postUrl = this._postUrl;

      const id = ++this._requestId;
      const ms = timeout ?? this._timeout;
      const tid = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`AgentHttpSseClient request timeout (${ms}ms): ${method}`));
      }, ms);

      this._pending.set(id, { resolve, reject, timer: tid });

      // POST the JSON-RPC request — response arrives via the SSE channel
      try {
        const res = await fetch(postUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...this._headers },
          body: JSON.stringify({ id, method, params })
        });
        if (!res.ok) {
          clearTimeout(tid);
          this._pending.delete(id);
          const body = await res.json().catch(() => null);
          reject(Object.assign(new Error(`AgentHttpSseClient HTTP ${res.status}: ${method}${body?.error ? ` — ${body.error}` : ''}`), { postUrl }));
        }
      } catch (err) {
        clearTimeout(tid);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _onSseMessage(e) {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    const pending = this._pending.get(msg.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pending.delete(msg.id);

    msg.error
      ? pending.reject(new Error(msg.error))
      : pending.resolve(msg.result);
  }

  _onSseClose() {
    this._es?.close(); // or it goes on reconnecting by itself
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error('AgentHttpSseClient connection closed unexpectedly'));
    }
    this._pending.clear();
    this._es = null;
    this._postUrl = null;
  }
};