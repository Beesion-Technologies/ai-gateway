// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis = require('@blazedpath/commons').BlzRedis;
const ILlmModelRepository = require('../../../../application/ports/persistence/ILlmModelRepository.js');

/**
 * RedisLlmModelRepository — Redis implementation of ILlmModelRepository.
 *
 * Key schema: one hash {prefix}models, field = model id → JSON record. insert()
 * uses HSETNX, so two replicas can't add the same model id at the same time.
 */
module.exports = class RedisLlmModelRepository extends ILlmModelRepository {

    /**
     * @param {object} [connection={}] - { host, port, password?, tls? }
     * @param {string} prefix
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[RedisLlmModelRepository] prefix is required');
        this._connection = connection;
        this._key = `${prefix}models`;
    }

    set Connection(connection) { this._connection = connection; }

    async list() {
        const all = (await BlzRedis.redisHgetall(this._connection, this._key)) ?? {};
        return Object.values(all).map(raw => JSON.parse(raw));
    }

    async get(id) {
        const raw = await BlzRedis.redisHget(this._connection, this._key, id);
        return raw ? JSON.parse(raw) : null;
    }

    async insert(record) {
        return (await BlzRedis.redisHsetnx(this._connection, this._key, record.id, JSON.stringify(record))) === 1;
    }

    async update(record) {
        await BlzRedis.redisHset(this._connection, this._key, record.id, JSON.stringify(record));
    }

    async delete(id) {
        await BlzRedis.redisHdel(this._connection, this._key, id);
    }
};
