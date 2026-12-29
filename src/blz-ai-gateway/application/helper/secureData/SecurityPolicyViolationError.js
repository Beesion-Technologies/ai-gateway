// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * SecurityPolicyViolationError — a call was blocked by the Secure Data policy.
 *
 * direction 'input'  → the request held blocked data; the LLM was never called (HTTP 400).
 * direction 'output' → the LLM response held blocked data it generated itself (HTTP 502).
 *
 * The message and body only ever name entity TYPES, never the detected value.
 */
module.exports = class SecurityPolicyViolationError extends Error {

    /**
     * @param {object} opts
     * @param {string[]} opts.entities - Canonical entity types that triggered the block.
     * @param {'input'|'output'} [opts.direction='input']
     */
    constructor({ entities = [], direction = 'input' } = {}) {
        const list = [...new Set(entities)];
        const message = direction === 'output'
            ? `The response of the model was discarded because it contains sensitive information (${list.join(', ')})`
            : `The request was blocked because it contains highly sensitive information (${list.join(', ')})`;
        super(message);
        this.name = 'SecurityPolicyViolation';
        this.entities = list;
        this.direction = direction;
        this.code = direction === 'output' ? 'SENSITIVE_DATA_OUTPUT_VIOLATION' : 'SENSITIVE_DATA_POLICY_VIOLATION';
        this.httpStatus = direction === 'output' ? 502 : 400;
    }

    toResponseBody() {
        return { error: 'SecurityPolicyViolation', message: this.message, code: this.code, entities: this.entities };
    }
};
