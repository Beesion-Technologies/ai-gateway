// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IRuntimeConfigRepository = require('../../../../application/ports/persistence/IRuntimeConfigRepository.js');
const RedisCounterStore = require('../counter/RedisCounterStore.js');

/** In-process (tests, single replica). */
class MemoryRuntimeConfigRepository extends IRuntimeConfigRepository {
    constructor() { super(); this._records = new Map(); }
    async list() { return [...this._records.values()].map(r => structuredClone(r)); }
    async get(section) { return this._records.has(section) ? structuredClone(this._records.get(section)) : null; }
    async set(record) { this._records.set(record.section, structuredClone(record)); }
    async delete(section) { this._records.delete(section); }
    async setIf(record, expectedVersion) {
        if ((this._records.get(record.section)?.version ?? 0) !== expectedVersion) return false;
        this._records.set(record.section, structuredClone(record));
        return true;
    }
}

// Compare-and-set of one field of the hash: the stored record's version must be ARGV[2] (0 = none).
const SET_IF = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
local v = 0
if cur then v = tonumber(cjson.decode(cur).version) or 0 end
if v ~= tonumber(ARGV[2]) then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
return 1`;

/**
 * Redis/Valkey: one hash ({prefix}runtime-config), a field per section (JSON).
 *   persistence.usecases.runtimeConfig: { adapter: redis, prefix: "gw:" }
 */
class RedisRuntimeConfigRepository extends IRuntimeConfigRepository {
    constructor({ client, connection = {}, prefix }) {
        super();
        if (!prefix) throw new Error('[RedisRuntimeConfigRepository] prefix is required');
        this._client = client ?? RedisCounterStore._createClient(connection);
        this._key = `${prefix}runtime-config`;
    }
    async list() { return Object.values(await this._client.hgetall(this._key) ?? {}).map(v => JSON.parse(v)); }
    async get(section) { const v = await this._client.hget(this._key, section); return v ? JSON.parse(v) : null; }
    async set(record) { await this._client.hset(this._key, record.section, JSON.stringify(record)); }
    async delete(section) { await this._client.hdel(this._key, section); }
    async setIf(record, expectedVersion) {
        return Number(await this._client.eval(SET_IF, 1, this._key, record.section, String(expectedVersion), JSON.stringify(record))) === 1;
    }
    async close() { try { await this._client.quit(); } catch { /* closed */ } }
}

/**
 * MongoDB: one document per section in `collection`.
 *   persistence.usecases.runtimeConfig: { adapter: mongodb, collection: GatewayRuntimeConfig }
 */
class MongoDbRuntimeConfigRepository extends IRuntimeConfigRepository {
    constructor({ connection, collection, mongo }) {
        super();
        if (!collection) throw new Error('[MongoDbRuntimeConfigRepository] collection is required');
        this._connection = connection;
        this._collection = collection;
        this._mongo = mongo ?? require('@beesionllc/commons').BlzMongodb;
    }
    _clean(doc) { if (!doc) return null; const { _id, ...rest } = doc; return rest; }
    async list() { return (await this._mongo.mongodbFind(this._connection, this._collection, {}, {})).map(d => this._clean(d)); }
    async get(section) { return this._clean(await this._mongo.mongodbFindOne(this._connection, this._collection, { section: { $eq: section } })); }
    async set(record) { await this._mongo.mongodbReplaceOne(this._connection, this._collection, { section: { $eq: record.section } }, record, { upsert: true }); }
    async delete(section) { await this._mongo.mongodbDeleteOne(this._connection, this._collection, { section: { $eq: section } }); }
    async setIf(record, expectedVersion) {
        if (!this._indexed) {
            // One document per section (the upsert below relies on it to refuse a concurrent first write).
            await this._mongo.mongodbCreateIndex(this._connection, this._collection, { section: 1 }, { unique: true });
            this._indexed = true;
        }
        try {
            const r = expectedVersion
                ? await this._mongo.mongodbReplaceOne(this._connection, this._collection, { section: { $eq: record.section }, version: { $eq: expectedVersion } }, record, {})
                : await this._mongo.mongodbReplaceOne(this._connection, this._collection, { section: { $eq: record.section }, version: { $exists: false } }, record, { upsert: true });
            return (r?.matchedCount ?? 0) + (r?.upsertedCount ?? 0) > 0;
        } catch (err) {
            if (err?.code === 11000) return false; // another replica stored the section first
            throw err;
        }
    }
}

module.exports = { MemoryRuntimeConfigRepository, RedisRuntimeConfigRepository, MongoDbRuntimeConfigRepository };
