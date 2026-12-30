// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ShortCache — what was read a moment ago, for data read on every request (who the caller is and what it may use).
 * Concurrent readers of a key share one read; clear() also forgets the reads in flight, so a write is seen
 * at once by this process. Failures and "not found" are never kept. Other processes see a write after `ttlMs`.
 */
class ShortCache {

    /** @param {{ ttlMs?: number, max?: number, now?: () => number }} [opts] - ttlMs 0 = no cache */
    constructor({ ttlMs = 5000, max = 500, now = Date.now } = {}) {
        this._ttlMs = ttlMs;
        this._max = max;
        this._now = now;
        this._entries = new Map(); // key → { promise, expires }, oldest first
    }

    /** @returns {Promise<*>} The value of `key`, read with `load` when it isn't known. Shared: not to be modified. */
    get(key, load) {
        if (!(this._ttlMs > 0)) return load();
        const hit = this._entries.get(key);
        if (hit && hit.expires > this._now()) return hit.promise;
        this._entries.delete(key);
        const entry = { promise: null, expires: Infinity }; // the time counts from the answer
        const forget = () => { if (this._entries.get(key) === entry) this._entries.delete(key); };
        entry.promise = Promise.resolve().then(load).then((value) => {
            if (value === null || value === undefined) forget();
            else entry.expires = this._now() + this._ttlMs;
            return value;
        }, (err) => { forget(); throw err; });
        this._entries.set(key, entry);
        for (const [k, e] of this._entries) { // the expired ones are at the front
            if (e === entry || (this._entries.size <= this._max && e.expires > this._now())) break;
            this._entries.delete(k);
        }
        return entry.promise;
    }

    clear() { this._entries.clear(); }

    get size() { return this._entries.size; }

    /**
     * A repository whose `reads` go through a ShortCache. Any call that is not a read (get…, list…, search…)
     * empties it when it ends, whether it worked or not.
     * @template T
     * @param {T} repository
     * @param {string[]} reads - Methods to cache, by their arguments.
     * @returns {T}
     */
    static reads(repository, reads, opts = {}) {
        if (opts.ttlMs === 0) return repository;
        const cache = new ShortCache(opts);
        const cached = new Set(reads);
        const wrapped = new Map();
        const wrap = (name, fn) => {
            if (cached.has(name)) return (...args) => cache.get(`${name}:${JSON.stringify(args)}`, () => fn.apply(repository, args));
            if (/^(get|list|search|find|exists|has|count|init|hydrate|ensure)/.test(name)) return fn.bind(repository);
            return (...args) => {
                let result;
                try { result = fn.apply(repository, args); } catch (err) { cache.clear(); throw err; }
                if (typeof result?.then !== 'function') { cache.clear(); return result; }
                return result.finally(() => cache.clear());
            };
        };
        return new Proxy(repository, {
            get(target, name) {
                const value = target[name];
                if (typeof value !== 'function' || typeof name !== 'string' || name === 'constructor') return value;
                if (wrapped.get(name)?.fn !== value) wrapped.set(name, { fn: value, call: wrap(name, value) });
                return wrapped.get(name).call;
            },
            set(target, name, value) { target[name] = value; cache.clear(); return true; },
        });
    }
}

module.exports = ShortCache;
