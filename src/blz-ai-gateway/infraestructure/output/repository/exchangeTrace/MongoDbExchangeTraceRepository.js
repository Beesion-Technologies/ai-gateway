// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb                 = require('@blazedpath/commons').BlzMongodb;
const BlzUuid                    = require('@blazedpath/commons').BlzUuid;
const BlzDatetimes                = require('@blazedpath/commons').BlzDatetimes;
const IExchangeTraceRepository   = require('../../../../application/ports/persistence/IExchangeTraceRepository.js');

/**
 * MongoDbExchangeTraceRepository — MongoDB implementation of IExchangeTraceRepository.
 * Stores one trace document per exchangeId — `save()` upserts, so re-saving the same
 * exchangeId overwrites its trace instead of creating a duplicate.
 */
module.exports = class MongoDbExchangeTraceRepository extends IExchangeTraceRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI (e.g. 'mongodb://localhost:27017')
     * @param {string} [connection.db]  - Database name          (e.g. 'ai_gateway')
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[MongoDbExchangeTraceRepository] prefix is required');
        this._prefix    = prefix;
        this.connection = connection;
    }

    set Connection(connection) { this.connection = connection; }

    async save(entity) {
        if (!entity?.exchangeId) throw new Error('exchangeId is required');
        const lastModifiedAt = BlzDatetimes.now();
        await BlzMongodb.mongodbUpdateOne(
            this.connection,
            `${this._prefix}ExchangeTraces`,
            { exchangeId: { $eq: entity.exchangeId } },
            {
                $set: {
                    conversationId: entity.conversationId ?? null,
                    taskId: entity.taskId ?? null,
                    trace: entity.trace,
                    lastModifiedAt,
                },
                $setOnInsert: {
                    id: BlzUuid.uuid(),
                    exchangeId: entity.exchangeId,
                    created: lastModifiedAt,
                },
            },
            { upsert: true }
        );
        return this.get(entity.exchangeId);
    }

    async get(exchangeId) {
        return BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}ExchangeTraces`, { exchangeId: { $eq: exchangeId } });
    }

    async listByConversationId(conversationId) {
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}ExchangeTraces`, { conversationId: { $eq: conversationId } });
    }

    async listByTaskId(taskId) {
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}ExchangeTraces`, { taskId: { $eq: taskId } });
    }

    async remove(exchangeId) {
        const existing = await this.get(exchangeId);
        if (!existing) throw new Error(`exchange trace with exchangeId ${exchangeId} not found`);
        await BlzMongodb.mongodbDeleteOne(this.connection, `${this._prefix}ExchangeTraces`, { exchangeId: { $eq: exchangeId } });
        return existing;
    }
};
