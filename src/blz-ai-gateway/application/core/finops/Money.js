// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Decimal = require('decimal.js');

/**
 * Money — every cost computation of the gateway goes through here, on decimal.js, never on
 * binary floating point (0.1 + 0.2 !== 0.3, 3 × 0.02 × 1e3 = 60.00000000000001…).
 *
 * Units:
 *   nano-USD  (1e-9 USD)  costNanoUsd — what a call costs and what is stored: an integer, so it
 *                         is exact and sums in MongoDB/ClickHouse never drift. One token of a
 *                         $0.02 / 1M-token embedding is 20 nano-USD (it rounded to 0 in micro-USD).
 *   micro-USD (1e-6 USD)  costMicroUsd — kept on records, summaries and the API for compatibility,
 *                         now with up to 3 decimals (nano / 1000); FinOps limits (budgets) and
 *                         their counters are whole micro-USD (Limit.js contract).
 *   USD                   costUsd — display, CSV, the gateway.llm.cost_usd metric.
 *
 * Conversions are exact in decimal; a value returned as a JS number is the nearest double of
 * an exact decimal (0.02 stays 0.02 when printed), never the result of float arithmetic.
 * Rounding: half up, the usual money rule.
 */
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

const NANO_PER_MICRO = 1000;
const NANO_PER_USD = 1e9;
const MICRO_PER_USD = 1e6;

/** A finite number (or numeric string) as a Decimal; anything else → null. */
function dec(v) {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof D || v instanceof Decimal) return new D(v);
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) return null;
    // A number goes through its shortest decimal form (0.1 → "0.1"), a string as written.
    return new D(typeof v === 'string' ? v.trim() : n);
}

/** Decimal → JS number (nearest double of the exact decimal). */
const num = (d) => (d === null ? null : d.toNumber());

module.exports = {
    Decimal: D,
    NANO_PER_MICRO,
    NANO_PER_USD,
    MICRO_PER_USD,
    dec,

    /** True for a stored cost in nano-USD (a safe integer). */
    isNano(v) {
        return Number.isSafeInteger(v);
    },

    /** A decimal amount → the nearest whole number of the same unit (half up). */
    round(value) {
        const d = dec(value);
        return d === null ? null : d.toDecimalPlaces(0).toNumber();
    },

    /** Decimal amount of nano-USD → integer nano-USD (half up). */
    roundNano(value) {
        const d = dec(value);
        return d === null ? null : d.toDecimalPlaces(0).toNumber();
    },

    /** micro-USD (integer or decimal) → integer nano-USD. */
    nanoFromMicro(micro) {
        const d = dec(micro);
        return d === null ? null : d.times(NANO_PER_MICRO).toDecimalPlaces(0).toNumber();
    },

    /** USD → integer nano-USD. */
    nanoFromUsd(usd) {
        const d = dec(usd);
        return d === null ? null : d.times(NANO_PER_USD).toDecimalPlaces(0).toNumber();
    },

    /** nano-USD → micro-USD with up to 3 decimals (exact). */
    microFromNano(nano) {
        const d = dec(nano);
        return d === null ? null : num(d.dividedBy(NANO_PER_MICRO));
    },

    /** nano-USD → whole micro-USD (half up) — FinOps budget counters. */
    microRoundedFromNano(nano) {
        const d = dec(nano);
        return d === null ? null : d.dividedBy(NANO_PER_MICRO).toDecimalPlaces(0).toNumber();
    },

    /** nano-USD → USD. */
    usdFromNano(nano) {
        const d = dec(nano);
        return d === null ? null : num(d.dividedBy(NANO_PER_USD));
    },

    /** micro-USD → USD. */
    usdFromMicro(micro) {
        const d = dec(micro);
        return d === null ? null : num(d.dividedBy(MICRO_PER_USD));
    },

    /**
     * Cost of a usage record (or a call context) in nano-USD: `costNanoUsd` when present, else
     * the `costMicroUsd` of records written before nano-USD existed. null = no price.
     */
    nanoOf(record) {
        if (!record) return null;
        if (Number.isSafeInteger(record.costNanoUsd)) return record.costNanoUsd;
        if (typeof record.costMicroUsd === 'number' && Number.isFinite(record.costMicroUsd)) return module.exports.nanoFromMicro(record.costMicroUsd);
        return null;
    },

    /** Exact sum of amounts in the same unit (nulls skipped). */
    sum(values) {
        let total = new D(0);
        for (const v of values) {
            const d = dec(v);
            if (d !== null) total = total.plus(d);
        }
        return total.toNumber();
    },

    /** a + b, exact (null counts as 0). */
    add(a, b) {
        return (dec(a) ?? new D(0)).plus(dec(b) ?? new D(0)).toNumber();
    },

    /** a − b, exact (null counts as 0). */
    sub(a, b) {
        return (dec(a) ?? new D(0)).minus(dec(b) ?? new D(0)).toNumber();
    },
};
