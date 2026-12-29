// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IResponseCache = require('../../../../application/ports/persistence/IResponseCache.js');
const RedisCounterStore = require('../counter/RedisCounterStore.js');

/**
 * RedisResponseCache — cached responses in Redis/Valkey (`SET … EX`), shared by
 * every replica. Eviction past the TTL is Redis's own (set a maxmemory policy
 * such as allkeys-lru on a dedicated instance if the cache may grow large).
 *
 *   persistence.usecases.responseCache:
 *     adapter: redis
 *     prefix:  "gw:cache:"
 * Connection: persistence.connections.redis.
 */
module.exports = class RedisResponseCache extends IResponseCache {

    constructor({ client, connection = {}, prefix }) {
        super();
        if (!prefix) throw new Error('[RedisResponseCache] prefix is required');
        this._client = client ?? RedisCounterStore._createClient(connection);
        this._prefix = prefix;
    }

    async get(key) {
        return this._client.get(this._prefix + key);
    }

    async set(key, value, ttlSeconds) {
        await this._client.set(this._prefix + key, value, 'EX', Math.max(1, Math.ceil(ttlSeconds)));
    }

    async delete(key) {
        await this._client.del(this._prefix + key);
    }

    async close() {
        try { await this._client.quit(); } catch { /* already closed */ }
    }
};
