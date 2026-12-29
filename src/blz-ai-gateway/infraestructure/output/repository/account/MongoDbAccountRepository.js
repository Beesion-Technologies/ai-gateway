// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb         = require('@blazedpath/commons').BlzMongodb;
const BlzUuid            = require('@blazedpath/commons').BlzUuid;
const BlzDatetimes       = require('@blazedpath/commons').BlzDatetimes;
const IAccountRepository = require('../../../../application/ports/persistence/IAccountRepository.js');

/**
 * MongoDbAccountRepository — MongoDB implementation of IAccountRepository.
 */
module.exports = class MongoDbAccountRepository extends IAccountRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI
     * @param {string} [connection.db]  - Database name
     * @param {string} prefix
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[MongoDbAccountRepository] prefix is required');
        this._prefix    = prefix;
        this.connection = connection;
    }

    set Connection(connection) { this.connection = connection; }

    async create(tenantId, name) {
        const created = BlzDatetimes.now();
        const account = { id: BlzUuid.uuid(), tenantId, name, users: [], createdAt: created, updatedAt: created };
        await BlzMongodb.mongodbInsertOne(this.connection, `${this._prefix}Accounts`, account);
        return account;
    }

    async get(id) {
        const account = await BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Accounts`, { id: { $eq: id } });
        if (!account) throw new Error(`account with id ${id} not found`);
        return account;
    }

    async listByTenant(tenantId) {
        return BlzMongodb.mongodbFind(this.connection, `${this._prefix}Accounts`, { tenantId: { $eq: tenantId } });
    }

    async getByUsername(username) {
        return BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Accounts`, { 'users.username': { $eq: username } });
    }

    async getByApiKeyHash(hash) {
        return BlzMongodb.mongodbFindOne(this.connection, `${this._prefix}Accounts`, { $or: [
            { 'users.apikeyHash': { $eq: hash } },
            { 'users.apikeys.hash': { $eq: hash } },
            { 'users.apikeys.previous.hash': { $eq: hash } },
        ] });
    }

    async setUserRoles(accountId, username, roles) {
        const updated = await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Accounts`,
            { id: { $eq: accountId }, 'users.username': { $eq: username } },
            { $set: { 'users.$.roles': roles, updatedAt: BlzDatetimes.now() } }
        );
        if (!updated.matchedCount) throw Object.assign(new Error(`user "${username}" not found in account "${accountId}"`), { httpStatus: 404, code: 'USER_NOT_FOUND' });
        return this.get(accountId);
    }

    async addUserApiKey(accountId, username, key) {
        const updated = await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Accounts`,
            { id: { $eq: accountId }, 'users.username': { $eq: username } },
            { $push: { 'users.$.apikeys': key }, $set: { updatedAt: BlzDatetimes.now() } }
        );
        if (!updated.matchedCount) throw Object.assign(new Error(`user "${username}" not found in account "${accountId}"`), { httpStatus: 404, code: 'USER_NOT_FOUND' });
    }

    /** One key's fields, in place (arrayFilters): concurrent changes to other keys aren't lost. */
    async updateUserApiKey(accountId, username, keyId, patch) {
        const $set = { updatedAt: BlzDatetimes.now() };
        for (const [field, value] of Object.entries(patch)) $set[`users.$[u].apikeys.$[k].${field}`] = value;
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Accounts`,
            { id: { $eq: accountId } },
            { $set },
            { arrayFilters: [{ 'u.username': { $eq: username } }, { 'k.id': { $eq: keyId } }] }
        );
    }

    async setLlmLimits(accountId, adapterId, limits) {
        await this.get(accountId);
        const field = `llmLimits.${adapterId}`;
        const update = limits
            ? { $set: { [field]: limits, updatedAt: BlzDatetimes.now() } }
            : { $unset: { [field]: '' }, $set: { updatedAt: BlzDatetimes.now() } };
        await BlzMongodb.mongodbUpdateOne(this.connection, `${this._prefix}Accounts`, { id: { $eq: accountId } }, update);
        return this.get(accountId);
    }

    async remove(id) {
        await this.get(id);
        await BlzMongodb.mongodbDeleteOne(this.connection, `${this._prefix}Accounts`, { id: { $eq: id } });
    }

    async addUser(accountId, username, apikeyHash, apikeyEncrypted = null) {
        await this.get(accountId);
        const updated = await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Accounts`,
            { id: { $eq: accountId }, 'users.username': { $eq: username } },
            { $set: { 'users.$.apikeyHash': apikeyHash, 'users.$.apikeyEncrypted': apikeyEncrypted, updatedAt: BlzDatetimes.now() } }
        );
        if (!updated.matchedCount) {
            await BlzMongodb.mongodbUpdateOne(
                this.connection, `${this._prefix}Accounts`,
                { id: { $eq: accountId } },
                { $push: { users: { username, apikeyHash, apikeyEncrypted } }, $set: { updatedAt: BlzDatetimes.now() } }
            );
        }
        return this.get(accountId);
    }

    async removeUser(accountId, username) {
        await this.get(accountId);
        await BlzMongodb.mongodbUpdateOne(
            this.connection, `${this._prefix}Accounts`,
            { id: { $eq: accountId } },
            { $pull: { users: { username } }, $set: { updatedAt: BlzDatetimes.now() } }
        );
        return this.get(accountId);
    }

};
