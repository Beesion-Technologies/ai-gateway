// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb = require('@beesionllc/commons').BlzMongodb;
const IDocumentRepository = require('../../../../application/ports/persistence/IDocumentRepository.js');

/**
 * MongoDbDocumentRepository — MongoDB implementation of IDocumentRepository.
 *
 * Base implementation for all name-keyed document stores (tools, resources,
 * prompts, permissions, roles, agent cards, connections).
 * Used directly by McpRepository, AuthorizationRepository, and ConnectionService.
 */
module.exports = class MongoDbDocumentRepository extends IDocumentRepository {

    /**
     * @param {string} collection       - MongoDB collection name
     * @param {object} [connection={}]
     * @param {string} [connection.uri] - MongoDB connection URI
     * @param {string} [connection.db]  - Database name
     * @param {object} [opts={}]
     * @param {boolean} [opts.enabledOnly=true] - list() returns only documents with
     *   `annotations.enabled: true` (MCP tools/resources/prompts). Pass false for
     *   documents that carry no annotations (permissions, roles), or list() never
     *   returns any of them.
     */
    constructor(collection, connection = {}, { enabledOnly = true } = {}) {
        super();
        this._connection = connection;
        this._collection = collection;
        this._enabledOnly = enabledOnly;
    }

    set Connection(connection) { this._connection = connection; }
    async save(entity) {
        const { _id, ...entityToSet } = entity;
        await BlzMongodb.mongodbUpdateOne(
            this._connection, this._collection,
            { name: { $eq: entity.name } },
            { $set: entityToSet },
            { upsert: true }
        );
    }

    async insert(entity) {
        const { _id, ...doc } = entity;
        try {
            await BlzMongodb.mongodbInsertOne(this._connection, this._collection, doc);
        } catch (err) {
            if (err.code === 11000) throw Object.assign(new Error(`Document "${entity.name}" already exists`), { duplicate: true });
            throw err;
        }
    }

    async ensureUniqueName() {
        await BlzMongodb.mongodbCreateIndex(this._connection, this._collection, { name: 1 }, { unique: true });
    }

    async saveMany(items = []) {
        if (!items.length) return;
        let ops = [];
        for (const item of items) {
            const { _id, ...itemData } = item;
            ops.push({ updateOne: { filter: { name: item.name }, update: { $set: itemData }, upsert: true } });
        }
        return await BlzMongodb.mongodbBulkWrite(this._connection, this._collection, ops);
    }

    async load(entities = []) {
        await this.saveMany(entities);
    }

    async get(name) {
        const doc = await BlzMongodb.mongodbFindOne(
            this._connection, this._collection, { name: { $eq: name } }
        );
        return doc || null;
    }

    /** First document, not deleted, whose `uri` matches (MCP resources: stored by name, read by uri). */
    async getByUri(uri) {
        const [doc] = await BlzMongodb.mongodbFind(
            this._connection, this._collection,
            { uri: { $eq: uri }, 'annotations.deleted': { $ne: true } },
            { sort: { name: 1 }, limit: 1 }
        );
        return doc ?? null;
    }

    async delete(name) { return this.remove(name); }

    async deleteByConnection(connectionName) {
        await BlzMongodb.mongodbDeleteMany(
            this._connection, this._collection,
            { 'annotations.connection': { $eq: connectionName } }
        );
    }

    async remove(name) {
        return BlzMongodb.mongodbDeleteOne(
            this._connection, this._collection, { name: { $eq: name } }
        );
    }

    async removeMany(names = []) {
        if (!names.length) return;
        return BlzMongodb.mongodbDeleteMany(
            this._connection, this._collection, { name: { $in: names } }
        );
    }

    async list({ connection, cursor = null, domains = null } = {}) {
        const pageSize = 100;
        const cursorFilter = cursor ? { name: { $gt: this._decodeCursor(cursor) } } : {};
        const connectionFilter = connection ? { 'annotations.connection': { $eq: connection } } : {};
        const query = {
            ...cursorFilter, ...connectionFilter, ...this._buildDomainFilter(domains),
            ...(this._enabledOnly ? { 'annotations.enabled': { $eq: true } } : {}),
            'annotations.deleted': { $ne: true },
        };
        const result = await BlzMongodb.mongodbFind(
            this._connection, this._collection, query,
            { sort: { name: 1 }, limit: pageSize + 1 }
        );
        const hasMore = result.length > pageSize;
        const records = hasMore ? result.slice(0, pageSize) : result;
        const nextCursor = hasMore ? this._encodeCursor(records[records.length - 1].name) : null;
        return { records, nextCursor };
    }

    /** Every document of a connection, disabled and deleted included, sorted by name. */
    async findByConnection(connection) {
        return BlzMongodb.mongodbFind(
            this._connection, this._collection,
            { 'annotations.connection': { $eq: connection } },
            { sort: { name: 1 } }
        );
    }

    /** Names of the documents in use (not deleted nor disabled), sorted. Light: only the names travel. */
    async listNames({ connection, domains } = {}) {
        const query = { 'annotations.deleted': { $ne: true }, 'annotations.enabled': { $ne: false }, ...this._buildDomainFilter(domains) };
        if (connection) query['annotations.connection'] = { $eq: connection };
        const docs = await BlzMongodb.mongodbFind(this._connection, this._collection, query, { sort: { name: 1 }, projection: { _id: 0, name: 1 } });
        return docs.map(d => d.name);
    }

    /**
     * The documents with those names, sorted by name, without their schema history (it can outweigh the document).
     * With view 'simple', only what search() returns with it.
     */
    async getMany(names = [], { view } = {}) {
        if (!names.length) return [];
        return BlzMongodb.mongodbFind(this._connection, this._collection, { name: { $in: names } },
            { sort: { name: 1 }, projection: this._buildProjection(view) ?? { 'annotations.schemaHistory': 0 } });
    }

    async exists(name) {
        const count = await BlzMongodb.mongodbCountDocuments(
            this._connection, this._collection, { name: { $eq: name } }
        );
        return count > 0;
    }

    /** `names`: only among these. */
    async search({ connection, name, names, description, tags, enabled, domains, limit = 20, offset = 0, view } = {}) {
        // They come as strings from a query string: the MongoDB driver ignores those, and offset + limit concatenates.
        limit = Number(limit) || 20;
        offset = Number(offset) || 0;
        const query = this._buildSearchQuery({ connection, name, names, description, tags, enabled, domains });
        const projection = this._buildProjection(view);
        const [items, total] = await Promise.all([
            BlzMongodb.mongodbFind(this._connection, this._collection, query,
                { sort: { name: 1 }, limit, skip: offset, projection }),
            BlzMongodb.mongodbCountDocuments(this._connection, this._collection, query),
        ]);
        return { items, total, limit, offset };
    }

    _buildSearchQuery({ connection, name, names, description, tags, enabled, domains } = {}) {
        const query = { 'annotations.deleted': { $ne: true }, ...this._buildDomainFilter(domains) };
        if (connection) query['annotations.connection'] = connection;
        if (enabled !== undefined) query['annotations.enabled'] = enabled;
        if (name) query.name = { $regex: name, $options: 'i' };
        if (names) query.name = { ...query.name, $in: names };
        if (description) query.description = { $regex: description, $options: 'i' };
        if (tags?.length) query.tags = { $all: tags };
        return query;
    }

    /**
     * Tenant-domain filter — entities without an annotations.domain stay
     * visible to everyone; only domain-tagged entities get filtered, and
     * only when the caller has a resolved Tenant.domains list (see
     * TenantDomainResolver). `domains` null/empty means "don't filter".
     */
    _buildDomainFilter(domains) {
        if (!domains?.length) return {};
        return { $or: [{ 'annotations.domain': { $exists: false } }, { 'annotations.domain': { $in: domains } }] };
    }

    /**
     * Offset-based search across every document's `skills[]` array,
     * flattened into { agentName: doc.name, skill } pairs — used by
     * AgentGateway.searchSkills(). Not a generic IDocumentRepository method;
     * only meaningful for documents shaped like agent cards.
     *
     * Domain filtering here is per-SKILL (skill.domain, set at registration
     * time — see AgentGateway.register()), not per-card — a skill can carry
     * a different domain than its parent agent's own annotations.domain via
     * overrides.skills[].domain, so cards aren't pre-filtered by domain
     * before flattening (that would wrongly exclude an allowed skill whose
     * parent agent's own domain isn't in the caller's list).
     */
    async searchSkills({ connection, cardName, cardDescription, id, name, description, domains, limit = 20, offset = 0, view } = {}) {
        // They come as strings from a query string: the MongoDB driver ignores those, and offset + limit concatenates.
        limit = Number(limit) || 20;
        offset = Number(offset) || 0;
        const cardQuery = { 'annotations.deleted': { $ne: true } };
        if (connection) cardQuery['annotations.connection'] = connection;
        if (cardName) cardQuery.name = { $regex: cardName, $options: 'i' };
        if (cardDescription) cardQuery.description = { $regex: cardDescription, $options: 'i' };

        const cards = await BlzMongodb.mongodbFind(this._connection, this._collection, cardQuery);

        const flattened = [];
        for (const card of cards) {
            for (const skill of card.skills ?? []) {
                flattened.push({ agentName: card.name, skill });
            }
        }

        const filtered = flattened
            .filter(({ skill }) => !id || skill.id?.toLowerCase().includes(id.toLowerCase()))
            .filter(({ skill }) => !name || skill.name?.toLowerCase().includes(name.toLowerCase()))
            .filter(({ skill }) => !description || skill.description?.toLowerCase().includes(description.toLowerCase()))
            .filter(({ skill }) => !domains?.length || !skill.domain || domains.includes(skill.domain))
            .sort((a, b) => a.agentName.localeCompare(b.agentName) || a.skill.id?.localeCompare(b.skill.id));

        const total = filtered.length;
        const items = filtered.slice(offset, offset + limit).map(({ agentName, skill }) => ({
            agentName,
            skill: view === 'simple' ? { id: skill.id, name: skill.name, description: skill.description } : skill,
        }));
        return { items, total, limit, offset };
    }

    _buildProjection(view) {
        return view === 'simple'
            ? { _id: 0, name: 1, uri: 1, description: 1, 'annotations.enabled': 1, 'annotations.connection': 1 }
            : undefined;
    }

    _encodeCursor(value) { return Buffer.from(String(value)).toString('base64'); }
    _decodeCursor(cursor) {
        try { return Buffer.from(cursor, 'base64').toString('utf8'); }
        catch { throw new Error('Invalid cursor'); }
    }
};