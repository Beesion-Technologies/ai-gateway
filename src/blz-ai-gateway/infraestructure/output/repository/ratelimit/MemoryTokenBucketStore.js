// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ITokenBucketStore = require('../../../../application/ports/persistence/ITokenBucketStore.js');

/** MemoryTokenBucketStore — in-process buckets (tests, single replica). Not shared across replicas. */
module.exports = class MemoryTokenBucketStore extends ITokenBucketStore {

    constructor({ now = Date.now } = {}) {
        super();
        this._now = now;
        this._buckets = new Map(); // key → { tokens, ts }
    }

    _refill({ key, capacity, refillPerSecond }) {
        const now = this._now();
        const b = this._buckets.get(key) ?? { tokens: capacity, ts: now };
        b.tokens = Math.min(capacity, b.tokens + ((now - b.ts) / 1000) * refillPerSecond);
        b.ts = now;
        this._buckets.set(key, b);
        if (now >= (this._nextSweep ?? 0)) {
            this._nextSweep = now + 60000;
            // Not used in an hour: full again, the same as none.
            for (const [k, old] of this._buckets) if (now - old.ts > 3600000) this._buckets.delete(k);
        }
        return b;
    }

    async take(entries) {
        const buckets = entries.map(e => this._refill(e));
        for (let i = 0; i < entries.length; i++) {
            const { capacity, refillPerSecond, cost } = entries[i];
            const b = buckets[i];
            if (b.tokens < cost && b.tokens < capacity) {
                return { ok: false, index: i, remaining: Math.floor(b.tokens), retryAfterMs: Math.ceil(((Math.min(cost, capacity) - b.tokens) / refillPerSecond) * 1000) };
            }
        }
        // Single-threaded: everything checked, now take.
        buckets.forEach((b, i) => { b.tokens -= entries[i].cost; });
        return { ok: true, remaining: buckets.map(b => Math.floor(b.tokens)) };
    }

    async adjust(entry, delta) {
        const b = this._refill(entry);
        b.tokens = Math.min(entry.capacity, b.tokens + delta);
        return Math.floor(b.tokens);
    }
};
