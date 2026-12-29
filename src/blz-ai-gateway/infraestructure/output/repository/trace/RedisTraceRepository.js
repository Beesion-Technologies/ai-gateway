// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis         = require('@blazedpath/commons').BlzRedis;
const ITraceRepository = require('../../../../application/ports/persistence/ITraceRepository.js');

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
    }

    set Connection(connection) { this._connection = connection; }

    async add(taskId, type, data) {
        if (!taskId) return;
        await BlzRedis.redisRpush(this._connection, this._key(taskId),
            JSON.stringify({ type, data, timestamp: new Date().toISOString() }));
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