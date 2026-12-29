// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb          = require('@beesionllc/commons').BlzMongodb;
const BlzDatetimes        = require('@beesionllc/commons').BlzDatetimes;
const IExchangeRepository = require('../../../../application/ports/persistence/IExchangeRepository.js');

/**
 * MongoDbExchangeRepository — MongoDB implementation of IExchangeRepository.
 * Manages only the Exchanges collection — split out from MongoDbConversationRepository
 * so it can be configured (adapter/prefix) independently via its own `exchange`
 * persistence usecase. Cross-collection concerns (touching the parent conversation's
 * lastModifiedAt) are orchestrated by ConversationService, not here.
 */
module.exports = class MongoDbExchangeRepository extends IExchangeRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI (e.g. 'mongodb://localhost:27017')
     * @param {string} [connection.db]  - Database name          (e.g. 'ai_gateway')
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[MongoDbExchangeRepository] prefix is required');
        this._prefix    = prefix;
        this.connection = connection;
    }

    set Connection(connection) { this.connection = connection; }

    async insert(entity) {
        const created = BlzDatetimes.now();
        const exchange = { ...entity, created, lastModifiedAt: created };
        await BlzMongodb.mongodbInsertOne(this.connection, `${this._prefix}Exchanges`, exchange);
        return exchange;
    }

    async get(id) {
        return BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Exchanges`, { id: { $eq: id } });
    }

    async update(id, patch) {
        const lastModifiedAt = BlzDatetimes.now();
        const mergedPatch = { ...patch, $set: { ...(patch.$set || {}), lastModifiedAt } };
        await BlzMongodb.mongodbUpdateOne(this.connection, `${this._prefix}Exchanges`, { id: { $eq: id } }, mergedPatch);
        return this.get(id);
    }

    async remove(id, removedBy) {
        const exchange = await this.get(id);
        if (!exchange) throw new Error(`exchange with id ${id} not found`);
        const removedAt = BlzDatetimes.now();
        await BlzMongodb.mongodbUpdateOne(
            this.connection,
            `${this._prefix}Exchanges`,
            { id: { $eq: id } },
            { $set: { removed: true, removedAt, removedBy, lastModifiedAt: removedAt } }
        );
        return this.get(id);
    }

    async purgeByConversation(conversationId) {
        const r = await BlzMongodb.mongodbDeleteMany(this.connection, `${this._prefix}Exchanges`, { conversationId: { $eq: conversationId } });
        return r?.deletedCount ?? 0;
    }

    async listByConversation(conversationId) {
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}Exchanges`, { conversationId: { $eq: conversationId }, removed: { $ne: true } });
    }

    async removeAllByConversation(conversationId, removedBy, removedAt) {
        await BlzMongodb.mongodbUpdateMany(
            this.connection,
            `${this._prefix}Exchanges`,
            { conversationId: { $eq: conversationId }, removed: { $ne: true } },
            { $set: { removed: true, removedAt, removedBy, lastModifiedAt: removedAt } }
        );
    }

    async search({ conversationId, order = 'asc', limit = 20, offset = 0 } = {}) {
        if (!conversationId) throw new Error('conversationId is required');
        const query = { conversationId: { $eq: conversationId }, removed: { $ne: true } };
        const numericLimit = Number(limit) || 20;
        const numericOffset = Number(offset) || 0;
        const sortDirection = order === 'desc' ? -1 : 1;
        const [items, total] = await Promise.all([
            BlzMongodb.mongodbFind(this.connection, `${this._prefix}Exchanges`, query,
                { sort: { created: sortDirection }, limit: numericLimit, skip: numericOffset }),
            BlzMongodb.mongodbCountDocuments(this.connection, `${this._prefix}Exchanges`, query),
        ]);
        return { items, total, limit: numericLimit, offset: numericOffset };
    }
};
