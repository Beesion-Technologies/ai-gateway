// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ICounterStore = require('../../../../application/ports/persistence/ICounterStore.js');

/** MemoryCounterStore — in-process counters (tests, single replica). Not shared across replicas. */
module.exports = class MemoryCounterStore extends ICounterStore {

    constructor({ now = Date.now } = {}) {
        super();
        this._now = now;
        this._values = new Map(); // key → { value, expiresAt }
    }

    _read(key) {
        const entry = this._values.get(key);
        if (!entry) return 0;
        if (entry.expiresAt !== null && entry.expiresAt <= this._now()) {
            this._values.delete(key);
            return 0;
        }
        return entry.value;
    }

    /** Keys carry their time window: the expired ones are never asked for again. */
    _sweep() {
        const now = this._now();
        if (now < (this._nextSweep ?? 0)) return;
        this._nextSweep = now + 60000;
        for (const [key, e] of this._values) if (e.expiresAt !== null && e.expiresAt <= now) this._values.delete(key);
    }

    _write(key, value, ttlSeconds) {
        this._sweep();
        const existing = this._values.get(key);
        const expiresAt = existing && existing.expiresAt !== null && existing.expiresAt > this._now()
            ? existing.expiresAt
            : (ttlSeconds ? this._now() + ttlSeconds * 1000 : null);
        this._values.set(key, { value, expiresAt });
        return value;
    }

    async reserve(entries) {
        // Single-threaded: check everything first, then add — atomic by construction.
        for (let i = 0; i < entries.length; i++) {
            const { key, amount, limit } = entries[i];
            const current = this._read(key);
            if (limit !== undefined && limit !== null && current + amount > limit) return { ok: false, index: i, current };
        }
        return { ok: true, values: entries.map(({ key, amount, ttlSeconds }) => this._write(key, this._read(key) + amount, ttlSeconds)) };
    }

    async incrBy(key, amount, ttlSeconds = null) {
        return this._write(key, this._read(key) + amount, ttlSeconds);
    }

    async get(keys) {
        return keys.map(k => this._read(k));
    }

    async setOnce(key, ttlSeconds = null) {
        if (this._values.has(key) && this._read(key) !== 0) return false;
        this._write(key, 1, ttlSeconds);
        return true;
    }
};
