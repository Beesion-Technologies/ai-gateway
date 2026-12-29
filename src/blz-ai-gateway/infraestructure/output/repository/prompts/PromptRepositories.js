// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IPromptRepository = require('../../../../application/ports/persistence/IPromptRepository.js');

const conflict = (name, version) => Object.assign(new Error(`prompt "${name}" already has version ${version}`), { httpStatus: 409, code: 'PROMPT_VERSION_EXISTS' });
const LABEL = /^[A-Za-z0-9._-]{1,64}$/;

class MemoryPromptRepository extends IPromptRepository {
    constructor() { super(); this._prompts = new Map(); }
    async list() { return [...this._prompts.values()].map(p => structuredClone(p)); }
    async get(name) { return this._prompts.has(name) ? structuredClone(this._prompts.get(name)) : null; }
    async addVersion(name, version, { description } = {}) {
        const p = this._prompts.get(name) ?? { name, description: description ?? null, versions: [], labels: {}, updatedAt: null };
        if (p.versions.some(v => v.version === version.version)) throw conflict(name, version.version);
        p.versions.push(structuredClone(version));
        if (description !== undefined) p.description = description;
        p.updatedAt = new Date().toISOString();
        this._prompts.set(name, p);
    }
    async setLabel(name, label, version) { const p = this._prompts.get(name); if (p) { p.labels[label] = version; p.updatedAt = new Date().toISOString(); } }
    async removeLabel(name, label) { const p = this._prompts.get(name); if (p) delete p.labels[label]; }
}

/**
 * MongoDB: one document per prompt; versions appended atomically with a guard on the
 * version (a concurrent duplicate fails instead of overwriting), labels set in place.
 *   persistence.usecases.prompts: { adapter: mongodb, collection: GatewayPrompts }
 */
class MongoDbPromptRepository extends IPromptRepository {
    constructor(connection, collection, { mongo } = {}) {
        super();
        if (!collection) throw new Error('[MongoDbPromptRepository] collection is required');
        this._connection = connection;
        this._collection = collection;
        this._mongo = mongo ?? require('@beesionllc/commons').BlzMongodb;
    }
    _clean(d) { if (!d) return null; const { _id, ...rest } = d; return rest; }
    async list() { return (await this._mongo.mongodbFind(this._connection, this._collection, {}, { sort: { name: 1 } })).map(d => this._clean(d)); }
    async get(name) { return this._clean(await this._mongo.mongodbFindOne(this._connection, this._collection, { name: { $eq: name } })); }
    async addVersion(name, version, { description } = {}) {
        const now = new Date().toISOString();
        await this._mongo.mongodbUpdateOne(this._connection, this._collection, { name: { $eq: name } },
            { $setOnInsert: { name, versions: [], labels: {}, description: description ?? null } }, { upsert: true });
        const set = { updatedAt: now, ...(description !== undefined ? { description } : {}) };
        const r = await this._mongo.mongodbUpdateOne(this._connection, this._collection,
            { name: { $eq: name }, 'versions.version': { $ne: version.version } },
            { $push: { versions: version }, $set: set });
        if (!r?.matchedCount) throw conflict(name, version.version);
    }
    async setLabel(name, label, version) {
        if (!LABEL.test(label)) throw Object.assign(new Error('invalid label'), { httpStatus: 400, code: 'INVALID_PROMPT' });
        await this._mongo.mongodbUpdateOne(this._connection, this._collection, { name: { $eq: name } }, { $set: { [`labels.${label}`]: version, updatedAt: new Date().toISOString() } });
    }
    async removeLabel(name, label) {
        if (!LABEL.test(label)) return;
        await this._mongo.mongodbUpdateOne(this._connection, this._collection, { name: { $eq: name } }, { $unset: { [`labels.${label}`]: '' } });
    }
}

module.exports = { MemoryPromptRepository, MongoDbPromptRepository };
