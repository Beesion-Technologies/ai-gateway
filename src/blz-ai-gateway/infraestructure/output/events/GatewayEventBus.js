// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { EventEmitter }     = require('events');
const IGatewayEventBus     = require('../../../application/ports/IGatewayEventBus.js');

/**
 * GatewayEventBus — EventEmitter implementation of IGatewayEventBus.
 *
 * Guarantees:
 *   1. A failing listener NEVER propagates into the gateway — errors are caught
 *      and re-emitted as 'listener.error'.
 *   2. Async listeners are fire-and-forget — the gateway does not await them.
 *   3. Wildcard '*' receives every event as { event, context }.
 *   4. Zero overhead when no listeners are attached.
 *
 * ─── Event catalogue ──────────────────────────────────────────────────────────
 *
 *   LLM
 *     gateway.llm.called       { taskId, agentName, model, turn, messageCount, tools }
 *     gateway.llm.responded    { taskId, agentName, model, stopReason, usage, latency }
 *     gateway.llm.failed       { taskId, agentName, error }
 *
 *   MCP tool
 *     gateway.tool.called      { taskId, agentName, toolName, role, args }
 *     gateway.tool.completed   { taskId, agentName, toolName, duration, isError }
 *     gateway.tool.denied      { taskId, agentName, toolName, role }
 *     gateway.tool.failed      { taskId, agentName, toolName, error }
 *
 *   A2A task
 *     gateway.task.received    { taskId, agentName, skill, role, username }
 *     gateway.task.completed   { taskId, agentName, skill, duration }
 *     gateway.task.failed      { taskId, agentName, skill, error }
 *     gateway.task.blocked     { taskId, agentName, skill, reason }
 *
 *   A2A delegation
 *     gateway.agent.delegated  { parentTaskId, agentName, skill, delegatedTaskId }
 *     gateway.agent.returned   { parentTaskId, agentName, skill, state, isError }
 *
 *   Approval
 *     gateway.approval.granted  { approvalId, taskId, reviewedBy, reviewNote }
 *     gateway.approval.rejected { approvalId, taskId, reviewedBy, reviewNote }
 *
 *   Auth
 *     gateway.auth.denied      { taskId, resource, action, role }
 *
 *   Meta
 *     listener.error           { event, err, context }  — a listener threw
 *
 * ─── Usage ────────────────────────────────────────────────────────────────────
 *
 *   const bus = new GatewayEventBus();
 *
 *   bus.on('gateway.task.completed', ({ taskId, agentName, duration }) => {
 *       billing.record({ taskId, agentName, duration });
 *   });
 *
 *   bus.on('gateway.approval.granted', async ({ approvalId, taskId, reviewedBy }) => {
 *       await slack.notify(`Task ${taskId} approved by ${reviewedBy}`);
 *   });
 *
 *   // Wildcard — receives every event
 *   bus.on('*', ({ event, context }) => console.debug('[event]', event, context));
 *
 *   // Catch listener failures
 *   bus.on('listener.error', ({ event, err }) => logger.error(event, err));
 */
class GatewayEventBus extends IGatewayEventBus {

    constructor() {
        super();
        this._emitter = new EventEmitter();
        this._emitter.setMaxListeners(50);
    }

    /**
     * Emits an event safely.
     * Listener errors are caught and re-emitted as 'listener.error'.
     * Also emits on '*' for wildcard subscribers.
     *
     * @param {string} event
     * @param {object} context
     */
    emit(event, context) {
        try {
            this._emitter.emit(event, context);
            if (event !== '*' && event !== 'listener.error') {
                this._emitter.emit('*', { event, context });
            }
        } catch (err) {
            try {
                this._emitter.emit('listener.error', { event, err, context });
            } catch { /* last-resort swallow */ }
        }
    }

    on(event, listener)  { this._emitter.on(event, listener);  return this; }
    off(event, listener) { this._emitter.off(event, listener); return this; }
    removeAllListeners()  { this._emitter.removeAllListeners(); return this; }
}

module.exports = GatewayEventBus;