// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AgentServerDispatcher — shared A2A protocol dispatch logic.
 *
 * Used by all AgentServer adapters (HTTP, HttpSse, Stdio, WebSocket).
 * Maps A2A method names to agentServer calls.
 *
 * A2A Methods:
 *   agents.saveAgent     → agentServer.saveAgent(config)
 *   agents.deleteAgent   → agentServer.deleteAgent(agentName)
 *   agents.getAgent      → agentServer.getAgent(agentName)
 *   agents.getCard       → agentServer.getCard(agentName)
 *   agents.listCards     → agentServer.listCards({ limit, offset })   (registry feed)
 *   agents.welcome       → agentServer.welcome(agentName, skill, data)
 *   tasks.send           → agentServer.sendTask(payload)
 *   tasks.get            → agentServer.getTask(taskId)
 *   tasks.cancel         → agentServer.cancelTask(taskId)
 *   tasks.fail           → agentServer.failTask(taskId, errorMessage)
 *   tasks.delete         → agentServer.deleteTask(taskId)
 *   tasks.reply          → agentServer.replyTask(taskId, payload)
 *   tasks.getTrace       → agentServer.getTrace(taskId)
 *   tasks.deleteTrace    → agentServer.deleteTrace(taskId)
 */
module.exports = class AgentServerDispatcher {

  constructor(agentServer) {
    this._agentServer = agentServer;
  }

  async dispatch(method, params = {}) {
    switch (method) {

      // ── Agent management ──────────────────────────────────────────────────
      case 'agents.saveAgent':
        return this._agentServer.saveAgent(params.config || params);

      case 'agents.deleteAgent':
        return this._agentServer.deleteAgent(params.agentName);

      case 'agents.getAgent':
        return this._agentServer.getAgent(params.agentName);

      // ── Discovery ─────────────────────────────────────────────────────────
      case 'agents.getCard':
        return this._agentServer.getCard(params.agentName);

      case 'agents.listCards':
        return this._agentServer.listCards({ limit: params.limit, offset: params.offset });

      case 'agents.welcome':
        return this._agentServer.welcome(params.agentName, params.skill, params.data || {});

      // ── Task lifecycle ────────────────────────────────────────────────────
      case 'tasks.send':
        return this._agentServer.sendTask(params.payload || params);

      case 'tasks.get':
        return this._agentServer.getTask(params.taskId);

      case 'tasks.cancel':
        return this._agentServer.cancelTask(params.taskId);

      case 'tasks.fail':
        return this._agentServer.failTask(params.taskId, params.errorMessage);

      case 'tasks.delete':
        return this._agentServer.deleteTask(params.taskId);

      case 'tasks.reply':
        return this._agentServer.replyTask(params.taskId, params.payload);

      // ── Trace ─────────────────────────────────────────────────────────────
      case 'tasks.getTrace':
        return this._agentServer.getTrace(params.taskId);

      case 'tasks.deleteTrace':
        return this._agentServer.deleteTrace(params.taskId);

      default: {
        const err    = new Error(`Unknown A2A method: "${method}"`);
        err._rpcCode = -32601;
        throw err;
      }
    }
  }

  /**
   * Wraps dispatch() for RPC transports (Stdio, WebSocket).
   * Always returns a response object — never throws.
   */
  async handle(msg) {
    const { id, method, params = {} } = msg ?? {};
    try {
      const result = await this.dispatch(method, params);
      return { id, result };
    } catch (err) {
      return { id, error: err.message };
    }
  }
};