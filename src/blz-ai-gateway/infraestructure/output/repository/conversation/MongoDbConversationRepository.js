// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb              = require('@beesionllc/commons').BlzMongodb;
const BlzUuid                 = require('@beesionllc/commons').BlzUuid;
const BlzDatetimes            = require('@beesionllc/commons').BlzDatetimes;
const IConversationRepository = require('../../../../application/ports/persistence/IConversationRepository.js');
const LikeMatcher             = require('../../../../application/helper/LikeMatcher.js');

/**
 * MongoDbConversationRepository — MongoDB implementation of IConversationRepository.
 * Manages only the Conversations collection — exchanges live in their own
 * IExchangeRepository, orchestrated together by ConversationService.
 */
module.exports = class MongoDbConversationRepository extends IConversationRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI (e.g. 'mongodb://localhost:27017')
     * @param {string} [connection.db]  - Database name          (e.g. 'ai_gateway')
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[MongoDbConversationRepository] prefix is required');
        this._prefix    = prefix;
        this.connection = connection;
    }

    set Connection(connection) { this.connection = connection; }

    async create(username, agentId, promptTypeId, code) {
        const created = BlzDatetimes.now();
        const conversation = {
            id: BlzUuid.uuid(), code, createdBy: username,
            created, lastModifiedAt: created, promptTypeId, agentId,
        };
        await BlzMongodb.mongodbInsertOne(this.connection, `${this._prefix}Conversations`, conversation);
        return conversation;
    }

    async get(id) {
        const conversation = await BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Conversations`, { id: { $eq: id } });
        if (!conversation) throw new Error(`conversation with id ${id} not found`);
        return conversation;
    }

    async getByCode(code) {
        return BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Conversations`, { code: { $eq: code } });
    }

    async list(filter) {
        const filterExpression = {};
        if (filter?.createdBy) filterExpression.createdBy = { $eq: filter.createdBy };
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}Conversations`, filterExpression);
    }

    async touchLastModified(id, lastModifiedAt) {
        await BlzMongodb.mongodbUpdateOne(
            this.connection,
            `${this._prefix}Conversations`,
            { id: { $eq: id } },
            { $set: { lastModifiedAt } }
        );
    }

    async purge(id) {
        await BlzMongodb.mongodbDeleteOne(this.connection, `${this._prefix}Conversations`, { id: { $eq: id } });
    }

    async removeConversation(id, removedBy) {
        const conversation = await BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Conversations`, { id: { $eq: id } });
        if (!conversation) throw new Error(`conversation with id ${id} not found`);
        const removedAt = BlzDatetimes.now();
        await BlzMongodb.mongodbUpdateOne(
            this.connection,
            `${this._prefix}Conversations`,
            { id: { $eq: id } },
            { $set: { removed: true, removedAt, removedBy, lastModifiedAt: removedAt } }
        );
        return this.get(id);
    }

    async searchConversations({ code, limit = 20, offset = 0 } = {}) {
        const query = {};
        if (code) {
            const { source, options } = LikeMatcher.toMongoRegex(code);
            query.code = { $regex: source, $options: options };
        }
        const numericLimit = Number(limit) || 20;
        const numericOffset = Number(offset) || 0;
        const [items, total] = await Promise.all([
            BlzMongodb.mongodbFind(this.connection, `${this._prefix}Conversations`, query,
                { sort: { lastModifiedAt: -1 }, limit: numericLimit, skip: numericOffset }),
            BlzMongodb.mongodbCountDocuments(this.connection, `${this._prefix}Conversations`, query),
        ]);
        return { items, total, limit: numericLimit, offset: numericOffset };
    }
};
