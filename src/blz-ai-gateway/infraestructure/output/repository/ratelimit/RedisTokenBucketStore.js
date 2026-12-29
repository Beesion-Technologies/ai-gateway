// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ITokenBucketStore = require('../../../../application/ports/persistence/ITokenBucketStore.js');
const RedisCounterStore = require('../counter/RedisCounterStore.js');

// One bucket per key (a Redis hash { t: tokens, ts: last refill in ms }), using the server's
// clock so every replica sees the same time. KEYS[1]; ARGV: capacity, refill/s, cost, force (1 = no check)
// Returns { ok (1|0), floor(tokens), retryAfterMs }.
const TAKE = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local force = ARGV[4] == '1'
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local b = redis.call('HMGET', KEYS[1], 't', 'ts')
local tokens = tonumber(b[1]) or capacity
local ts = tonumber(b[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * refill / 1000)
local ttl = math.ceil(capacity / refill) + 60
if not force and tokens < cost and tokens < capacity then
  redis.call('HSET', KEYS[1], 't', tostring(tokens), 'ts', now)
  redis.call('EXPIRE', KEYS[1], ttl)
  local need = math.min(cost, capacity) - tokens
  return {0, math.floor(tokens), math.ceil(need / refill * 1000)}
end
if force then tokens = math.min(capacity, tokens - cost) else tokens = tokens - cost end
redis.call('HSET', KEYS[1], 't', tostring(tokens), 'ts', now)
redis.call('EXPIRE', KEYS[1], ttl)
return {1, math.floor(tokens), 0}`;

/**
 * RedisTokenBucketStore — token buckets in Redis/Valkey (ioredis + Lua, atomic
 * per key, server clock). Several buckets of one call are taken one by one and
 * the earlier ones given back if a later one is empty — works the same in
 * cluster mode, where a call's keys live in different slots.
 *
 *   persistence.usecases.rateLimit:
 *     adapter: redis
 *     prefix:  "gw:ratelimit:"
 * Connection: persistence.connections.redis.
 */
module.exports = class RedisTokenBucketStore extends ITokenBucketStore {

    constructor({ client, connection = {} } = {}) {
        super();
        this._client = client ?? RedisCounterStore._createClient(connection);
        this._client.defineCommand?.('blzBucket', { numberOfKeys: 1, lua: TAKE });
    }

    async take(entries) {
        const taken = [];
        const remaining = [];
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const [ok, tokens, retryAfterMs] = await this._client.blzBucket(e.key, e.capacity, e.refillPerSecond, e.cost, '0');
            if (Number(ok) !== 1) {
                await Promise.all(taken.map(t => this.adjust(t, t.cost).catch(() => { })));
                return { ok: false, index: i, remaining: Number(tokens), retryAfterMs: Number(retryAfterMs) };
            }
            taken.push(e);
            remaining.push(Number(tokens));
        }
        return { ok: true, remaining };
    }

    async adjust(entry, delta) {
        // force: no check; a negative cost adds tokens (capped at capacity).
        const [, tokens] = await this._client.blzBucket(entry.key, entry.capacity, entry.refillPerSecond, -delta, '1');
        return Number(tokens);
    }

    async close() {
        try { await this._client.quit(); } catch { /* already closed */ }
    }
};
