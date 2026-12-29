// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IContentDetector — one content-safety check used by the ContentGuard (guardrails,
 * : prompt injection, jailbreaks, toxicity… It receives text already
 * protected by Secure Data, never real personal data.
 *
 * analyze() returns findings in canonical categories (see GuardrailPolicy.CATEGORIES),
 * score in [0, 1], and optionally the [start, end) span the finding covers (needed
 * by `redact` rules). Throwing means "detector unavailable" (the policy's failMode decides).
 */
module.exports = class IContentDetector {
    /** @returns {string} */
    get name() { throw new Error('not implemented'); }

    /**
     * @param {string} text
     * @param {{ direction: 'input'|'output'|'tool_result', languages?: string[] }} opts
     * @returns {Promise<{ category: string, score: number, span?: [number, number] }[]>}
     */
    async analyze(text, opts) { throw new Error('not implemented'); }
};
