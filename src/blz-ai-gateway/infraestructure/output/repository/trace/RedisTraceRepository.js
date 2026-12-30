// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis         = require('@beesionllc/commons').BlzRedis;
const ITraceRepository = require('../../../../application/ports/persistence/ITraceRepository.js');

/** Longer than any task: its record lasts an hour after its last change. */
const TRACE_TTL_SECONDS = 7 * 24 * 3600;

/**
 * RedisTraceRepository — Redis implementation of ITraceRepository.
 * Renamed from TraceRepository. Identical behaviour.
 */
module.exports = class RedisTraceRepository extends ITraceRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.host]     - Redis host
     * @param {number} [connection.port]     - Redis port
     * @param {string} [connection.password] - Redis password (optional)
     * @param {boolean}[connection.tls]      - Enable TLS (optional)
     */
    constructor(connection = {}, prefix) {
        super();
        this._connection = connection;
        if (!prefix) throw new Error('[RedisTraceRepository] prefix is required');
        this._prefix = prefix;
        this._renewed = new Map(); // taskId → when its expiry was last set
    }

    set Connection(connection) { this._connection = connection; }

    async add(taskId, type, data) {
        if (!taskId) return;
        await BlzRedis.redisRpush(this._connection, this._key(taskId),
            JSON.stringify({ type, data, timestamp: new Date().toISOString() }));
        // Renewed when an entry is added a while after the last renewal: Redis must not keep every task forever.
        const now = Date.now();
        if (now - (this._renewed.get(taskId) ?? 0) < 600000) return;
        this._renewed.delete(taskId);
        this._renewed.set(taskId, now);
        if (this._renewed.size > 10000) this._renewed.delete(this._renewed.keys().next().value);
        await this.expire(taskId, TRACE_TTL_SECONDS);
    }

    async get(taskId) {
        const raw = await BlzRedis.redisLrange(this._connection, this._key(taskId), 0, -1);
        if (!raw?.length) return [];
        return raw.map(e => JSON.parse(e));
    }

    async expire(taskId, ttl) {
        if (!ttl) return;
        await BlzRedis.redisExpire(this._connection, this._key(taskId), ttl);
    }

    async delete(taskId) {
        await BlzRedis.redisDel(this._connection, this._key(taskId));
    }

    _key(taskId) { return `${this._prefix}${taskId}`; }
};