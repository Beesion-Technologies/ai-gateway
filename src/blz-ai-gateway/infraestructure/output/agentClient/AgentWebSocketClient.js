// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const WebSocket = require('ws');
const keepWsAlive = require('../../../../shared/WsKeepAlive.js');

/**
 * AgentWebSocketClient — A2A protocol client over WebSocket.
 *
 * Usage:
 *   const client = new AgentWebSocketClient({ url: 'ws://localhost:3001' });
 *   await client.connect();
 *   const task = await client.sendTask({ message: { ... } });
 *   await client.close();
 *
 * Timeout:
 *   Controlled via the `timeout` constructor option (ms, default 120 000).
 *   Applied both to the connect handshake and to individual RPC calls.
 *   Per-call overrides are not exposed here since A2A calls are uniform,
 *   but the internal _rpc() accepts an optional timeout for future use.
 */
module.exports = class AgentWebSocketClient {

  /**
   * @param {object} opts
   * @param {string} opts.url                 - Base server URL (ws:// or wss://)
   * @param {string} [opts.pathPrefix='']     - Optional path prefix
   * @param {object} [opts.headers={}]        - Headers sent during WS upgrade (e.g. Auth)
   * @param {number} [opts.timeout=120000]    - Connect + default RPC timeout in ms
   */
  constructor({ url, pathPrefix = '', headers = {}, timeout = 120000 }) {
    const prefix    = (pathPrefix || '').replace(/\/+$/, '');
    this._url       = (url || '').replace(/\/+$/, '') + prefix;
    this._headers   = headers;
    this._timeout   = timeout;
    this._ws        = null;
    this._pending   = new Map();   // id → { resolve, reject, timer }
    this._requestId = 0;
    this._connecting = null;       // in-flight connect promise (concurrency guard)
  }

  get isConnected() { return this._ws !== null && this._ws.readyState === WebSocket.OPEN; }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async connect() {
    if (this._ws) return;

    // Concurrency guard: if a connect() is already in flight, wait for it
    if (this._connecting) return this._connecting;

    this._connecting = this._doConnect().finally(() => {
      this._connecting = null;
    });

    return this._connecting;
  }

  async _doConnect() {
    await new Promise((resolve, reject) => {
      const ws  = new WebSocket(this._url, { headers: this._headers });
      const tid = setTimeout(() => {
        ws.terminate();
        reject(new Error(`AgentWebSocketClient connect timeout (${this._timeout}ms): ${this._url}`));
      }, this._timeout);

      ws.on('open', () => {
        clearTimeout(tid);
        this._ws = ws; keepWsAlive(ws);
        resolve();
      });
      ws.on('error',   (err) => { clearTimeout(tid); reject(err); });
      ws.on('message', (raw) => this._onMessage(raw));
      ws.on('close',   ()    => this._onClose());
    });
  }

  async close() {
    if (!this._ws) return;
    this._ws.close();
    // _onClose() handles cleanup of _ws and _pending
  }

  // ─── Agent management ──────────────────────────────────────────────────────

  async saveAgent(config)              { return this._rpc('agents.saveAgent',  { config }); }
  async deleteAgent(agentName)         { return this._rpc('agents.deleteAgent',{ agentName }); }
  async getAgent(agentName)            { return this._rpc('agents.getAgent',   { agentName }); }

  // ─── Discovery ─────────────────────────────────────────────────────────────

  async getCard(agentName)             { return this._rpc('agents.getCard',  { agentName }); }
  async listCards({ limit, offset } = {}) { return this._rpc('agents.listCards', { limit, offset }); }
  async welcome(agentName, skill, data = {}) {
    const r = await this._rpc('agents.welcome', { agentName, skill, data });
    return r?.welcome || r || '';
  }

  // ─── Task lifecycle ─────────────────────────────────────────────────────────

  async sendTask(payload)              { return this._rpc('tasks.send',        { payload }); }
  async getTask(taskId)                { return this._rpc('tasks.get',         { taskId }); }
  async cancelTask(taskId)             { return this._rpc('tasks.cancel',      { taskId }); }
  async failTask(taskId, errorMessage) { return this._rpc('tasks.fail',        { taskId, errorMessage }); }
  async deleteTask(taskId)             { return this._rpc('tasks.delete',      { taskId }); }
  async replyTask(taskId, payload)     { return this._rpc('tasks.reply',       { taskId, payload }); }

  // ─── Trace ─────────────────────────────────────────────────────────────────

  async getTrace(taskId)               { return this._rpc('tasks.getTrace',    { taskId }); }
  async deleteTrace(taskId)            { return this._rpc('tasks.deleteTrace', { taskId }); }

  // ─── Internals ─────────────────────────────────────────────────────────────

  async _rpc(method, params = {}, timeout) {
    if (!this._ws) await this.connect();

    return new Promise((resolve, reject) => {
      if (!this._ws) return reject(new Error('AgentWebSocketClient not connected'));

      const id  = ++this._requestId;
      const ms  = timeout ?? this._timeout;
      const tid = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`AgentWebSocketClient request timeout (${ms}ms): ${method}`));
      }, ms);

      this._pending.set(id, { resolve, reject, timer: tid });
      this._ws.send(JSON.stringify({ id, method, params }));
    });
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    const pending = this._pending.get(msg.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this._pending.delete(msg.id);

    msg.error
      ? pending.reject(new Error(msg.error))
      : pending.resolve(msg.result);
  }

  _onClose() {
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error('AgentWebSocketClient connection closed unexpectedly'));
    }
    this._pending.clear();
    this._ws = null;
  }
};