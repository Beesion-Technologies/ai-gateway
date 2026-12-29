// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis = require('@blazedpath/commons').BlzRedis;
const IPriceRepository = require('../../../../application/ports/persistence/IPriceRepository.js');

/**
 * RedisPriceRepository — one hash `{prefix}prices`, field `adapterId|model|effectiveFrom`
 * → JSON record. insert() uses HSETNX, so two replicas can't write the same entry.
 *
 *   persistence.usecases.llmPrice:
 *     adapter: redis
 *     prefix:  "gw:prices:"
 */
module.exports = class RedisPriceRepository extends IPriceRepository {

    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[RedisPriceRepository] prefix is required');
        this._connection = connection;
        this._key = `${prefix}prices`;
    }

    set Connection(connection) { this._connection = connection; }

    async list() {
        const all = (await BlzRedis.redisHgetall(this._connection, this._key)) ?? {};
        return Object.values(all).map(raw => JSON.parse(raw));
    }

    async remove(record) {
        const n = await BlzRedis.redisHdel(this._connection, this._key, IPriceRepository.key(record));
        return Number(n) > 0;
    }

    async insert(record) {
        const created = await BlzRedis.redisHsetnx(this._connection, this._key, IPriceRepository.key(record), JSON.stringify(record));
        return created === 1 || created === true;
    }
};
