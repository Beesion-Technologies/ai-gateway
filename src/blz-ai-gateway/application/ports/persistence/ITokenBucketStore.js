// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ITokenBucketStore — token buckets shared by every replica (per-consumer rate
 * limits). A bucket holds up to `capacity` tokens and refills
 * continuously at `refillPerSecond`; unlike FinOps quotas there is no calendar
 * window, so a burst is followed by a steady rate (OpenAI-style RPM/TPM).
 *
 * take(): for each entry, atomically — refill, then
 *   if (tokens < cost and the bucket is not full) → stop: report it, give back the earlier ones
 *   else tokens -= cost
 * A full bucket always admits one call, even one costing more than the capacity
 * (a single big prompt must not be impossible); the bucket then goes negative
 * and the next calls wait.
 * adjust(): adds/removes tokens without any check (reconcile an estimate).
 */
module.exports = class ITokenBucketStore {
    /**
     * @param {{ key: string, capacity: number, refillPerSecond: number, cost: number }[]} entries
     * @returns {Promise<{ ok: true, remaining: number[] } | { ok: false, index: number, remaining: number, retryAfterMs: number }>}
     */
    async take(entries) { throw new Error('not implemented'); }

    /** delta > 0 gives tokens back, < 0 takes more. @returns {Promise<number>} tokens left */
    async adjust(entry, delta) { throw new Error('not implemented'); }

    async close() {}
};
