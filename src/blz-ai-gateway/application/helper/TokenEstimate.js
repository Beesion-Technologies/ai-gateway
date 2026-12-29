// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * TokenEstimate — what an LLM call will consume, BEFORE it runs: what quotas,
 * budgets and token rate limits reserve, to be reconciled with the real usage
 * afterwards. Deliberately simple and a bit pessimistic:
 *   input  ≈ serialized messages / 4 characters per token
 *   output = llm.maxTokens (or DEFAULT_MAX_OUTPUT_TOKENS when the caller didn't cap it)
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

module.exports = {
    DEFAULT_MAX_OUTPUT_TOKENS,

    /** @returns {{ inputTokens: number, outputTokens: number, totalTokens: number }} */
    of(request = {}) {
        let chars = 0;
        // Attachments (data: URLs — images, PDFs, audio) are not text tokens: a 1 MB audio
        // file must not reserve 300k tokens of quota. Their real usage is reconciled after.
        try { chars = JSON.stringify(request.messages ?? [], (k, v) => (typeof v === 'string' && v.startsWith('data:') && v.length > 256 ? '' : v)).length; } catch { chars = 0; }
        const inputTokens = Math.ceil(chars / 4);
        const maxTokens = request.llm?.maxTokens;
        const outputTokens = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_OUTPUT_TOKENS;
        return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    },

    /** Real tokens of a finished call (every class counts against token limits). */
    actual(usage = {}) {
        return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.cacheReadTokens ?? 0)
            + (usage.audioInputTokens ?? 0) + (usage.audioOutputTokens ?? 0);
    },
};
