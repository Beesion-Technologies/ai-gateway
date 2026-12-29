// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Money = require('./Money.js');

const D = Money.Decimal;

/**
 * CostCalculator — cost of one LLM call in nano-USD (1e-9 USD), an integer, so sums over
 * millions of calls never drift and a call of a few tokens of a cheap model is not rounded
 * away (1 token at $0.02 / 1M = 20 nano-USD; in whole micro-USD it was 0). Computed in decimal
 * (decimal.js, through Money), never in binary floating point.
 *
 * With prices in USD per 1M tokens: tokens × (USD / 1M tokens) = micro-USD; × 1000 = nano-USD,
 * so costNanoUsd = 1000 × Σ tokens_i × price_i (rounded once, at the end, half up).
 *
 * Token classes follow LlmProvider's normalized usage: inputTokens (fresh
 * input), outputTokens, cacheWriteTokens, cacheReadTokens. Providers that fold
 * cached tokens into inputTokens report 0 in the cache fields, so nothing is
 * counted twice. A missing cacheWrite/cacheRead price falls back to input.
 */
module.exports = {
    /**
     * @param {{ inputTokens?: number, outputTokens?: number, cacheWriteTokens?: number, cacheReadTokens?: number, audioDurationSeconds?: number, images?: number }} usage
     * @param {{ input: number, output: number, cacheWrite?: number, cacheRead?: number }|null} price
     * @returns {number|null} nano-USD (integer), or null when there is no price (never 0: unknown ≠ free).
     */
    costNanoUsd(usage, price) {
        if (!price) return null;
        const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? new D(Number(v)) : new D(0));
        const has = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
        const p = (v) => (v === undefined || v === null ? new D(0) : new D(v));
        const u = usage ?? {};
        // Audio/image tokens are priced apart (an audio token costs ~8× a text one): without their price
        // the cost is unknown — null, never a text-priced underestimate.
        if ((has(u.audioInputTokens) && price.audioInput === undefined)
            || (has(u.audioOutputTokens) && price.audioOutput === undefined)
            || (has(u.imageInputTokens) && price.imageInput === undefined)) return null;
        const micro = n(u.inputTokens).times(p(price.input))
            .plus(n(u.outputTokens).times(p(price.output)))
            .plus(n(u.cacheWriteTokens).times(p(price.cacheWrite ?? price.input)))
            .plus(n(u.cacheReadTokens).times(p(price.cacheRead ?? price.input)))
            // Non-token units: USD × 1e6 = micro-USD.
            .plus(n(u.audioDurationSeconds).dividedBy(60).times(p(price.audioPerMinute)).times(Money.MICRO_PER_USD))
            .plus(n(u.images).times(p(price.perImage)).times(Money.MICRO_PER_USD))
            .plus(n(u.characters).times(p(price.perMillionCharacters))) // USD per 1M chars × chars = micro-USD
            // Realtime audio tokens (per 1M tokens, like text).
            .plus(has(u.audioInputTokens) ? n(u.audioInputTokens).times(p(price.audioInput)) : new D(0))
            .plus(has(u.audioOutputTokens) ? n(u.audioOutputTokens).times(p(price.audioOutput)) : new D(0))
            .plus(n(u.audioCacheReadTokens).times(p(price.audioCacheRead ?? price.cacheRead ?? price.audioInput ?? price.input)))
            .plus(has(u.imageInputTokens) ? n(u.imageInputTokens).times(p(price.imageInput)) : new D(0));
        return micro.times(Money.NANO_PER_MICRO).toDecimalPlaces(0).toNumber();
    },

    /**
     * Same cost in micro-USD, with up to 3 decimals (nano / 1000) — the unit records and the API
     * have always carried. null when there is no price.
     */
    costMicroUsd(usage, price) {
        return Money.microFromNano(module.exports.costNanoUsd(usage, price));
    },

    /** micro-USD → USD (for display). */
    toUsd(costMicroUsd) {
        return Money.usdFromMicro(costMicroUsd);
    },

    /** nano-USD → USD (for display and the gateway.llm.cost metric). */
    nanoToUsd(costNanoUsd) {
        return Money.usdFromNano(costNanoUsd);
    },
};
