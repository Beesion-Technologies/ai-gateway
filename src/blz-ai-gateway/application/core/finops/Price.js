// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');

/**
 * Price — what a model costs, in USD per 1M tokens.
 *
 *   price:
 *     input:      3.00    # required
 *     output:     15.00   # required
 *     cacheWrite: 3.75    # optional — defaults to input
 *     cacheRead:  0.30    # optional — defaults to input
 *     effectiveFrom: 2026-01-01   # optional — applies from that date on (card: always, if omitted)
 *     audioPerMinute: 0.006       # optional — USD per minute of audio (speech-to-text models)
 *     perImage: 0.04              # optional — USD per generated image (image models)
 *     perMillionCharacters: 15    # optional — USD per 1M characters of input text (text-to-speech models)
 *     audioInput: 32              # optional — USD per 1M audio input tokens (realtime, token-billed STT)
 *     audioOutput: 64             # optional — USD per 1M audio output tokens (realtime)
 *     audioCacheRead: 0.4         # optional — USD per 1M cached audio input tokens (default: cacheRead, else audioInput)
 *     imageInput: 5               # optional — USD per 1M image input tokens (realtime)
 *   A call with audio or image tokens whose price lacks audioInput / audioOutput / imageInput costs
 *   null (unpriced: counted in unpricedRequests), never a text-priced underestimate.
 * input/output may be omitted (= 0) when audioPerMinute, perImage or perMillionCharacters is set.
 *     source: tarifario         # optional — where the price comes from (free text, ≤ 100)
 *     confirmed: false          # optional — false = provisional, to be confirmed
 *   source/confirmed describe the price; they don't change its version.
 *
 * Declared per model in a `.card.yaml` (`models[].price`) or added at runtime
 * (PUT /llm/providers/{id}/models/{model}/price).
 */
const FIELDS = ['input', 'output', 'cacheWrite', 'cacheRead'];
/** Realtime audio tokens (USD per 1M), only in prices that declare them. */
const AUDIO_TOKEN_FIELDS = ['audioInput', 'audioOutput', 'audioCacheRead', 'imageInput'];
/** Non-token units, only in versions of prices that use them (old version ids stay the same). */
const UNIT_FIELDS = ['audioPerMinute', 'perImage', 'perMillionCharacters', ...AUDIO_TOKEN_FIELDS];

function invalid(message) {
    return Object.assign(new Error(`invalid price: ${message}`), { httpStatus: 400, code: 'INVALID_PRICE' });
}

module.exports = {
    FIELDS,
    UNIT_FIELDS,

    /**
     * Validates and normalizes a price. Throws 400 INVALID_PRICE.
     * @param {object} raw
     * @returns {{ currency: 'USD', input: number, output: number, cacheWrite?: number, cacheRead?: number, effectiveFrom: string|null }}
     */
    normalize(raw) {
        if (!raw || typeof raw !== 'object') throw invalid('must be an object');
        const currency = raw.currency ?? 'USD';
        if (currency !== 'USD') throw invalid(`currency "${currency}" not supported (USD only)`);
        const price = { currency: 'USD' };
        const perUnit = UNIT_FIELDS.some(f => raw[f] !== undefined && raw[f] !== null);
        for (const field of [...FIELDS, ...UNIT_FIELDS]) {
            const value = raw[field];
            if (value === undefined || value === null) {
                if (field === 'input' || field === 'output') {
                    if (!perUnit) throw invalid(`"${field}" is required`);
                    price[field] = 0;
                }
                continue;
            }
            const n = typeof value === 'string' ? Number(value) : value;
            if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw invalid(`"${field}" must be a number >= 0 (USD per 1M tokens)`);
            price[field] = n;
        }
        if (raw.source !== undefined && raw.source !== null) {
            if (typeof raw.source !== 'string' || raw.source.length > 100) throw invalid('"source" must be a string (≤ 100)');
            price.source = raw.source;
        }
        if (raw.confirmed !== undefined && raw.confirmed !== null) {
            if (typeof raw.confirmed !== 'boolean') throw invalid('"confirmed" must be a boolean');
            price.confirmed = raw.confirmed;
        }
        if (raw.effectiveFrom !== undefined && raw.effectiveFrom !== null) {
            const date = new Date(raw.effectiveFrom);
            if (Number.isNaN(date.getTime())) throw invalid('"effectiveFrom" must be a date');
            price.effectiveFrom = date.toISOString();
        } else {
            price.effectiveFrom = null;
        }
        return price;
    },

    /** Short stable id of a price, recorded with each cost so it can be audited later. */
    version(price) {
        const units = UNIT_FIELDS.filter(f => price[f] !== undefined).map(f => `${f}=${price[f]}`);
        const canonical = JSON.stringify(FIELDS.map(f => price[f] ?? null).concat(price.effectiveFrom ?? null, ...units));
        return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 10);
    },
};
