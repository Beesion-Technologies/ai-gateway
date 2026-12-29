// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ICounterStore — integer counters shared by every replica, per time window
 * (FinOps quotas and budgets; later, rate limits). Keys expire on their own.
 *
 * reserve() is the admission check: for each entry, atomically
 *   if (current + amount > limit) → stop: report that entry, undo the ones already added
 *   else current += amount
 * Entries without `limit` are just added (counted, never rejected).
 */
module.exports = class ICounterStore {
    /**
     * @param {{ key: string, amount: number, limit?: number|null, ttlSeconds?: number|null }[]} entries
     * @returns {Promise<{ ok: true, values: number[] } | { ok: false, index: number, current: number }>}
     */
    async reserve(entries) { throw new Error('not implemented'); }

    /** Adds `amount` (may be negative). @returns {Promise<number>} the new value */
    async incrBy(key, amount, ttlSeconds = null) { throw new Error('not implemented'); }

    /** @returns {Promise<number[]>} current values (0 when missing) */
    async get(keys) { throw new Error('not implemented'); }

    /** Sets a flag once. @returns {Promise<boolean>} true only for the first caller */
    async setOnce(key, ttlSeconds = null) { throw new Error('not implemented'); }

    async close() {}
};
