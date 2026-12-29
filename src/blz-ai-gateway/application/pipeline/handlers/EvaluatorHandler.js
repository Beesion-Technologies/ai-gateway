// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * EvaluatorHandler
 *
 * Pipeline handler that evaluates the quality of agent responses.
 * Uses ResponseEvaluator to score relevance, accuracy, safety, format and toxicity.
 *
 * Only applies to output — no input handling needed.
 * Does NOT block by default — adds issues to context for observability.
 * Set blockOnFail=true to block the pipeline if quality thresholds are not met.
 *
 * Config key: 'evaluator'
 */
module.exports = class EvaluatorHandler {

    /**
     * @param {import('../../blz-agent-server/application/security/ResponseEvaluator')} evaluator
     * @param {object} [opts]
     * @param {boolean} [opts.blockOnFail=false] - Block pipeline if evaluation fails
     */
    constructor(evaluator, opts = {}) {
        this._evaluator   = evaluator;
        this._blockOnFail = opts.blockOnFail === true;
    }

    /**
     * Evaluates response quality after agent executes.
     * @param {import('../PipelineContext')} context
     */
    async handleOutput(context) {
        if (!context.response) return;

        const result = await this._evaluator.evaluate({
            skill:       context.skill,
            instruction: context.instruction,
            response:    context.response
        });

        context.evalResult = result;

        if (!result.passed) {
            result.issues.forEach(issue => context.addIssue(`Quality: ${issue}`));
            if (this._blockOnFail) {
                context.block(`Response quality below threshold (overall: ${result.overall.toFixed(2)})`);
            }
        }
    }
};