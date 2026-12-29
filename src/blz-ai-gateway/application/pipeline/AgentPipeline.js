// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('AgentPipeline');

const PipelineContext = require('./PipelineContext');

/**
 * AgentPipeline
 *
 * Orchestrates a configurable chain of handlers applied before and after
 * agent execution. Handlers are registered by name and activated per-agent
 * via configuration passed at register() time.
 *
 * Usage:
 *   const pipeline = new AgentPipeline();
 *   pipeline.register('sanitizer', new SanitizerHandler(sanitizer));
 *   pipeline.register('toxicity',  new ToxicityHandler(detector));
 *   pipeline.register('evaluator', new EvaluatorHandler(evaluator));
 *
 *   // In AgentGateway.sendTask():
 *   const context = pipeline.buildContext({ agentName, skill, roles, username, taskId, message });
 *   await pipeline.runInput(['sanitizer', 'toxicity'], context);
 *   if (context.blocked) throw new Error(context.blockReason);
 *   // ... execute agent ...
 *   context.response = agentResponse;
 *   await pipeline.runOutput(['toxicity', 'evaluator'], context);
 *   if (context.blocked) throw new Error(context.blockReason);
 */
module.exports = class AgentPipeline {

    constructor() {
        this._handlers = new Map();
    }

    /**
     * Registers a handler under a name that can be referenced in agent config.
     *
     * @param {string} name     - Handler identifier (e.g. 'sanitizer', 'toxicity')
     * @param {object} handler  - Object with handleInput() and/or handleOutput() methods
     */
    register(name, handler) {
        this._handlers.set(name, handler);
        return this;
    }

    /**
     * Builds a PipelineContext from a sendTask payload.
     * Extracts instruction and data from A2A message parts.
     *
     * @param {object} opts
     * @returns {PipelineContext}
     */
    buildContext({ agentName, skill, roles, username, taskId, message }) {
        const context = new PipelineContext({ agentName, skill, roles, username, taskId, message });

        // Extract instruction and data from A2A parts
        const parts = message?.parts || [];
        context.instruction = parts.find(p => p.type === 'text')?.text || '';
        context.data        = parts
            .filter(p => p.type === 'data')
            .reduce((acc, p) => Object.assign(acc, p.data), {});

        return context;
    }

    /**
     * Runs the input handler chain (before agent executes).
     * Stops immediately if any handler blocks the context.
     *
     * @param {string[]}        handlerNames - Ordered list of handler names to run
     * @param {PipelineContext} context
     */
    async runInput(handlerNames, context) {
        for (const name of (handlerNames || [])) {
            if (context.blocked) break;
            const handler = this._handlers.get(name);
            if (!handler) {
                log.warn(`Unknown input handler: "${name}"`);
                continue;
            }
            if (typeof handler.handleInput === 'function') {
                await handler.handleInput(context);
            }
        }
    }

    /**
     * Runs the output handler chain (after agent executes).
     * Stops immediately if any handler blocks the context.
     *
     * @param {string[]}        handlerNames - Ordered list of handler names to run
     * @param {PipelineContext} context
     */
    async runOutput(handlerNames, context) {
        for (const name of (handlerNames || [])) {
            if (context.blocked) break;
            const handler = this._handlers.get(name);
            if (!handler) {
                log.warn(`Unknown output handler: "${name}"`);
                continue;
            }
            if (typeof handler.handleOutput === 'function') {
                await handler.handleOutput(context);
            }
        }
    }
};