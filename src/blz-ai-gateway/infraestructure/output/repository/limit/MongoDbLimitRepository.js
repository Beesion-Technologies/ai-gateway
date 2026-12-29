// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb = require('@blazedpath/commons').BlzMongodb;
const ILimitRepository = require('../../../../application/ports/persistence/ILimitRepository.js');
const log = require('../../../../application/helper/Log.js').get('MongoDbLimitRepository');

/**
 * MongoDbLimitRepository — one document per limit, unique on `id`.
 *
 *   persistence.usecases.finopsLimit:
 *     adapter:        mongodb
 *     collection:     GatewayLimits
 *     refreshSeconds: 30
 */
module.exports = class MongoDbLimitRepository extends ILimitRepository {

    constructor(connection = {}, collection) {
        super();
        if (!collection) throw new Error('[MongoDbLimitRepository] collection is required');
        this.connection = connection;
        this._collection = collection;
    }

    set Connection(connection) { this.connection = connection; }

    async init() {
        try {
            await BlzMongodb.mongodbCreateIndex(this.connection, this._collection, { id: 1 }, { unique: true });
        } catch (err) {
            log.warn(`could not create the unique index on ${this._collection}.id: ${err.message}`);
        }
    }

    async list() {
        const docs = await BlzMongodb.mongodbFind(this.connection, this._collection, {}, {});
        return (docs ?? []).map(clean);
    }

    async get(id) {
        const doc = await BlzMongodb.mongodbFindOne(this.connection, this._collection, { id: { $eq: String(id) } });
        return doc ? clean(doc) : null;
    }

    async save(limit) {
        await BlzMongodb.mongodbReplaceOne(this.connection, this._collection, { id: { $eq: limit.id } }, { ...limit }, { upsert: true });
    }

    async delete(id) {
        const existed = await this.get(id);
        if (!existed) return false;
        await BlzMongodb.mongodbDeleteOne(this.connection, this._collection, { id: { $eq: String(id) } });
        return true;
    }
};

function clean(doc) {
    const { _id, ...limit } = doc;
    return limit;
}
