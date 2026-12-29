// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * SanitizerHandler
 *
 * Pipeline handler that sanitizes user input before it reaches the agent.
 * Detects prompt injection attempts in instruction and data payload.
 * Only applies to input — no output handling needed.
 *
 * Blocks the pipeline if injection is detected.
 *
 * Config key: 'sanitizer'
 */
module.exports = class SanitizerHandler {

    /**
     * @param {import('../../blz-agent-server/application/security/PromptSanitizer')} sanitizer
     */
    constructor(sanitizer) {
        this._sanitizer = sanitizer;
    }

    /**
     * @param {import('../PipelineContext')} context
     */
    async handleInput(context) {
        // Sanitize instruction
        try {
            context.instruction = this._sanitizer.sanitize(context.instruction);
        } catch (err) {
            if (err.code === 'PROMPT_INJECTION_DETECTED') {
                context.block('Prompt injection detected in instruction');
                return;
            }
            throw err;
        }

        // Sanitize structured data
        try {
            context.data = this._sanitizer.sanitizeData(context.data);
        } catch (err) {
            if (err.code === 'PROMPT_INJECTION_DETECTED') {
                context.block('Prompt injection detected in data payload');
                return;
            }
            throw err;
        }
    }
};