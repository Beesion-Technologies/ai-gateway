// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IResponseCache = require('../../../../application/ports/persistence/IResponseCache.js');

/**
 * MemoryResponseCache — in-process LRU with TTL (tests, single replica). Not
 * shared across replicas: each one warms its own cache.
 */
module.exports = class MemoryResponseCache extends IResponseCache {

    constructor({ maxEntries = 10000, now = Date.now } = {}) {
        super();
        this._maxEntries = maxEntries;
        this._now = now;
        this._entries = new Map(); // key → { value, expires } (Map order = LRU order)
    }

    async get(key) {
        const entry = this._entries.get(key);
        if (!entry) return null;
        this._entries.delete(key);
        if (entry.expires <= this._now()) return null;
        this._entries.set(key, entry); // most recently used last
        return entry.value;
    }

    async set(key, value, ttlSeconds) {
        this._entries.delete(key);
        this._entries.set(key, { value, expires: this._now() + ttlSeconds * 1000 });
        while (this._entries.size > this._maxEntries) this._entries.delete(this._entries.keys().next().value);
    }

    async delete(key) {
        this._entries.delete(key);
    }

    get size() {
        return this._entries.size;
    }
};
