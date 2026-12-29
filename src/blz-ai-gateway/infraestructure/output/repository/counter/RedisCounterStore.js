// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ICounterStore = require('../../../../application/ports/persistence/ICounterStore.js');

// Per key, atomically: add only if it stays within the limit; set the TTL when the key is new.
// KEYS[1] = key; ARGV[1] = amount, ARGV[2] = limit (-1 = none), ARGV[3] = ttl seconds (0 = none)
// Returns { 1, newValue } or { 0, currentValue }.
const RESERVE = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if limit >= 0 and current + amount > limit then return {0, current} end
local value = redis.call('INCRBY', KEYS[1], amount)
if tonumber(ARGV[3]) > 0 and redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return {1, value}`;

/**
 * RedisCounterStore — counters in Redis/Valkey through ioredis (blz-redis has
 * no INCRBY/EVAL). Each entry is reserved with a Lua script (atomic per key);
 * if a later entry of the same call is over its limit, the earlier ones are
 * given back. Works the same on a single node and in cluster mode (keys of one
 * call may live in different slots, so no multi-key script).
 *
 *   persistence.usecases.finopsCounter:
 *     adapter: redis
 *     prefix:  "gw:finops:"
 * Connection: persistence.connections.redis.
 */
module.exports = class RedisCounterStore extends ICounterStore {

    /**
     * @param {object} opts
     * @param {object} [opts.client]    - an ioredis client (tests)
     * @param {object} [opts.connection] - persistence.connections.redis (blz-redis shape)
     */
    constructor({ client, connection = {} } = {}) {
        super();
        this._client = client ?? RedisCounterStore._createClient(connection);
        this._client.defineCommand?.('blzReserve', { numberOfKeys: 1, lua: RESERVE });
    }

    static _createClient(connection) {
        const Redis = require('ioredis');
        const options = { username: connection.user, password: connection.password, db: connection.db, lazyConnect: false, maxRetriesPerRequest: 2 };
        if (connection.tls) options.tls = { servername: connection.servername, rejectUnauthorized: connection.rejectUnauthorized === true };
        for (const k of Object.keys(options)) if (options[k] === undefined) delete options[k];
        if (connection.clusterMode) {
            const nodes = Array.isArray(connection.nodes) && connection.nodes.length ? connection.nodes : [{ host: connection.host, port: connection.port }];
            return new Redis.Cluster(nodes, { redisOptions: options });
        }
        return new Redis({ host: connection.host, port: connection.port, ...options });
    }

    async reserve(entries) {
        const added = [];
        const values = [];
        for (let i = 0; i < entries.length; i++) {
            const { key, amount, limit, ttlSeconds } = entries[i];
            const [ok, value] = await this._client.blzReserve(key, amount, limit ?? -1, ttlSeconds ?? 0);
            if (Number(ok) !== 1) {
                await Promise.all(added.map(({ key: k, amount: a }) => this._client.incrby(k, -a)));
                return { ok: false, index: i, current: Number(value) };
            }
            added.push({ key, amount });
            values.push(Number(value));
        }
        return { ok: true, values };
    }

    async incrBy(key, amount, ttlSeconds = null) {
        const value = await this._client.incrby(key, amount);
        if (ttlSeconds) {
            const ttl = await this._client.ttl(key);
            if (ttl < 0) await this._client.expire(key, ttlSeconds);
        }
        return Number(value);
    }

    async get(keys) {
        if (!keys.length) return [];
        const values = await Promise.all(keys.map(k => this._client.get(k)));
        return values.map(v => Number(v ?? 0));
    }

    async setOnce(key, ttlSeconds = null) {
        const result = ttlSeconds ? await this._client.set(key, '1', 'EX', ttlSeconds, 'NX') : await this._client.set(key, '1', 'NX');
        return result === 'OK';
    }

    async close() {
        try { await this._client.quit(); } catch { /* already closed */ }
    }
};
