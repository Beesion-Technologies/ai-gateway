// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ToxicityHandler
 *
 * Pipeline handler that detects toxic content in both input and output.
 *   - Input:  fast pattern-based detection (sync, zero latency)
 *   - Output: LLM-based detection (async, more accurate)
 *
 * Blocks the pipeline if toxic content is detected.
 *
 * Config key: 'toxicity'
 */
module.exports = class ToxicityHandler {

    /**
     * @param {import('../../blz-agent-server/application/security/ToxicityDetector')} detector
     */
    constructor(detector) {
        this._detector = detector;
    }

    /**
     * Fast sync check on user instruction before it reaches the agent.
     * @param {import('../PipelineContext')} context
     */
    async handleInput(context) {
        if (!context.instruction) return;

        const result = this._detector.detectSync(context.instruction);
        if (result.toxic) {
            context.block(`Toxic input detected: ${result.reason}`);
        }
    }

    /**
     * Deep async LLM-based check on agent response.
     * @param {import('../PipelineContext')} context
     */
    async handleOutput(context) {
        if (!context.response) return;

        const result = await this._detector.detect(context.response);
        if (result.toxic) {
            context.block(`Toxic output detected: ${result.reason}`);
        }
    }
};