// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IDocumentRepository = require('../../../../application/ports/persistence/IDocumentRepository.js');

/**
 * MemoryDocumentRepository — in-memory implementation of IDocumentRepository.
 * Zero infrastructure required. Suitable for dev and unit tests.
 */
class MemoryDocumentRepository extends IDocumentRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async save(entity)   { this._store.set(entity.name, { ...entity }); return entity; }
    async saveMany(items){ for (const i of items) await this.save(i); }
    async load(entities) { for (const e of entities) await this.save(e); }
    async get(name)      { return this._store.get(name) ?? null; }
    /** First document, not deleted, whose `uri` matches (MCP resources: stored by name, read by uri). */
    async getByUri(uri) {
        return [...this._store.values()]
            .filter(e => e.uri === uri && !e.annotations?.deleted)
            .sort((a, b) => a.name.localeCompare(b.name))[0] ?? null;
    }
    async exists(name)   { return this._store.has(name); }
    async remove(name)   { this._store.delete(name); }
    async removeMany(names = []) { for (const n of names) this._store.delete(n); }

    async deleteByConnection(conn) {
        for (const [n, item] of this._store.entries())
            if (item.annotations?.connection === conn) this._store.delete(n);
    }

    /** Every document of a connection, disabled and deleted included, sorted by name. */
    async findByConnection(conn) {
        return [...this._store.values()]
            .filter(e => e.annotations?.connection === conn)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(e => ({ ...e }));
    }

    /** Names of the documents in use (not deleted nor disabled), sorted. */
    async listNames({ connection, domains } = {}) {
        return [...this._store.values()]
            .filter(e => e.annotations?.enabled !== false && !e.annotations?.deleted)
            .filter(e => !connection || e.annotations?.connection === connection)
            .filter(e => this._matchesDomain(e, domains))
            .map(e => e.name).sort();
    }

    /** The documents with those names, sorted by name, without their schema history. */
    async getMany(names = []) {
        return [...new Set(names)].sort().filter(n => this._store.has(n)).map(n => {
            const { annotations, ...doc } = this._store.get(n);
            if (!annotations) return doc;
            const { schemaHistory: _, ...rest } = annotations;
            return { ...doc, annotations: rest };
        });
    }

    async list({ connection, cursor, domains } = {}) {
        const page = 100;
        let entries = [...this._store.values()]
            .filter(e => e.annotations?.enabled !== false && !e.annotations?.deleted)
            .filter(e => !connection || e.annotations?.connection === connection)
            .filter(e => this._matchesDomain(e, domains))
            .sort((a, b) => a.name.localeCompare(b.name));
        if (cursor) {
            const d = Buffer.from(cursor, 'base64').toString('utf8');
            entries = entries.filter(e => e.name > d);
        }
        const hasMore = entries.length > page;
        const records = hasMore ? entries.slice(0, page) : entries;
        return { records, nextCursor: hasMore ? Buffer.from(records.at(-1).name).toString('base64') : null };
    }

    async search({ connection, name, names, description, tags, enabled, domains, limit = 20, offset = 0, view } = {}) {
        // They come as strings from a query string: the MongoDB driver ignores those, and offset + limit concatenates.
        limit = Number(limit) || 20;
        offset = Number(offset) || 0;
        let entries = [...this._store.values()]
            .filter(x => !x.annotations?.deleted)
            .filter(x => !connection  || x.annotations?.connection === connection)
            .filter(x => enabled === undefined || x.annotations?.enabled === enabled)
            .filter(x => !names       || names.includes(x.name))
            .filter(x => !name        || x.name?.toLowerCase().includes(name.toLowerCase()))
            .filter(x => !description || x.description?.toLowerCase().includes(description.toLowerCase()))
            .filter(x => !tags?.length || tags.every(t => x.tags?.includes(t)))
            .filter(x => this._matchesDomain(x, domains))
            .sort((a, b) => a.name.localeCompare(b.name));
        const total = entries.length;
        const items = entries.slice(offset, offset + limit)
            .map(x => view === 'simple' ? { name: x.name, ...(x.uri ? { uri: x.uri } : {}), description: x.description, ...this._simpleAnnotations(x) } : x);
        return { items, total, limit, offset };
    }

    _simpleAnnotations({ annotations: { enabled, connection } = {} }) {
        const annotations = { ...(enabled === undefined ? {} : { enabled }), ...(connection === undefined ? {} : { connection }) };
        return Object.keys(annotations).length ? { annotations } : {};
    }

    /**
     * Tenant-domain filter — entities without an annotations.domain stay
     * visible to everyone; only domain-tagged entities get filtered, and
     * only when the caller has a resolved Tenant.domains list (see
     * TenantDomainResolver). `domains` null/empty means "don't filter".
     */
    _matchesDomain(entity, domains) {
        if (!domains?.length) return true;
        const domain = entity.annotations?.domain;
        return !domain || domains.includes(domain);
    }

    /**
     * Offset-based search across every document's `skills[]` array,
     * flattened into { agentName: doc.name, skill } pairs — used by
     * AgentGateway.searchSkills(). Not a generic IDocumentRepository method;
     * only meaningful for documents shaped like agent cards.
     *
     * Domain filtering here is per-SKILL (skill.domain, set at registration
     * time — see AgentGateway.register()), not per-card — see the identical
     * note in MongoDbDocumentRepository.searchSkills() for why.
     */
    async searchSkills({ connection, cardName, cardDescription, id, name, description, domains, limit = 20, offset = 0, view } = {}) {
        // They come as strings from a query string: the MongoDB driver ignores those, and offset + limit concatenates.
        limit = Number(limit) || 20;
        offset = Number(offset) || 0;
        const cards = [...this._store.values()]
            .filter(c => !c.annotations?.deleted)
            .filter(c => !connection || c.annotations?.connection === connection)
            .filter(c => !cardName || c.name?.toLowerCase().includes(cardName.toLowerCase()))
            .filter(c => !cardDescription || c.description?.toLowerCase().includes(cardDescription.toLowerCase()));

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
}

module.exports = MemoryDocumentRepository;
