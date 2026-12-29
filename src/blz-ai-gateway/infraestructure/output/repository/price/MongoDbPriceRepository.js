// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb = require('@beesionllc/commons').BlzMongodb;
const IPriceRepository = require('../../../../application/ports/persistence/IPriceRepository.js');
const log = require('../../../../application/helper/Log.js').get('MongoDbPriceRepository');

/**
 * MongoDbPriceRepository — one document per price record, unique on `key`
 * (adapterId|model|effectiveFrom), so concurrent inserts can't duplicate it.
 *
 *   persistence.usecases.llmPrice:
 *     adapter:    mongodb
 *     collection: GatewayPrices
 */
module.exports = class MongoDbPriceRepository extends IPriceRepository {

    constructor(connection = {}, collection) {
        super();
        if (!collection) throw new Error('[MongoDbPriceRepository] collection is required');
        this.connection = connection;
        this._collection = collection;
    }

    set Connection(connection) { this.connection = connection; }

    async init() {
        try {
            await BlzMongodb.mongodbCreateIndex(this.connection, this._collection, { key: 1 }, { unique: true });
        } catch (err) {
            log.warn(`could not create the unique index on ${this._collection}.key: ${err.message}`);
        }
    }

    async list() {
        const docs = await BlzMongodb.mongodbFind(this.connection, this._collection, {}, {});
        return (docs ?? []).map(({ _id, key, ...record }) => record);
    }

    async remove(record) {
        const r = await BlzMongodb.mongodbDeleteOne(this.connection, this._collection, { key: { $eq: IPriceRepository.key(record) } });
        return (r?.deletedCount ?? 0) > 0;
    }

    async insert(record) {
        try {
            await BlzMongodb.mongodbInsertOne(this.connection, this._collection, { ...record, key: IPriceRepository.key(record) });
            return true;
        } catch (err) {
            if (err?.code === 11000 || /duplicate key/i.test(err?.message ?? '')) return false;
            throw err;
        }
    }
};
