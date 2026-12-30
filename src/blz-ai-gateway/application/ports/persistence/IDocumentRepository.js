// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// ── IDocumentRepository ───────────────────────────────────────────────────────
// Base for all name-keyed document stores:
// McpRepository (tools/resources/prompts), AuthorizationRepository (permissions/roles),
// ConnectionService repositories (MCP + A2A connections), AgentRepository (agent cards).

module.exports = class IDocumentRepository {
    set Connection(_) {}
    async save(entity)                       { throw new Error('not implemented'); }
    /** Insert-only: throws an Error with `duplicate: true` if a document with that name exists.
     *  Stores with real unique indexes override it to make the check atomic across processes. */
    async insert(entity) {
        if (await this.exists(entity.name)) throw Object.assign(new Error(`Document "${entity.name}" already exists`), { duplicate: true });
        return this.save(entity);
    }
    /** Makes `name` unique at the store level (concurrent upserts from several replicas
     *  can't create duplicates). No-op for stores that are unique by construction. */
    async ensureUniqueName()                 {}
    async saveMany(items = [])               { throw new Error('not implemented'); }
    async load(entities = [])                { for (const e of entities) await this.save(e); }
    async get(name)                          { throw new Error('not implemented'); }
    /** First document, not deleted, with that `uri` (MCP resources) — @returns {Promise<object|null>} */
    async getByUri(uri)                      { throw new Error('not implemented'); }
    async exists(name)                       { throw new Error('not implemented'); }
    async remove(name)                       { throw new Error('not implemented'); }
    async delete(name)                       { return this.remove(name); }
    async removeMany(names = [])             { for (const n of names) await this.remove(n); }
    async deleteByConnection(connectionName) { throw new Error('not implemented'); }
    /** Every document of a connection, disabled and deleted included — @returns {Promise<object[]>} */
    async findByConnection(connectionName)   { throw new Error('not implemented'); }
    /** Names in use (not deleted nor disabled), sorted — @returns {Promise<string[]>} */
    async listNames(opts)                    { throw new Error('not implemented'); }
    /** Documents by name, sorted, without schema history — @returns {Promise<object[]>} */
    async getMany(names)                     { throw new Error('not implemented'); }
    /** Cursor-based — for MCP protocol (tools/list, resources/list…)
     *  @returns {Promise<{ records: object[], nextCursor: string|null }>} */
    async list(opts)                         { throw new Error('not implemented'); }
    /** Offset-based — for admin/UI
     *  @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>} */
    async search(opts)                       { throw new Error('not implemented'); }
    /** Agent-card-shaped documents only — flattens every document's skills[]
     *  into { agentName, skill } pairs, offset-paginated. Used exclusively
     *  by AgentGateway.searchSkills(); no meaning for tools/resources/prompts.
     *  @returns {Promise<{ items: Array<{agentName: string, skill: object}>, total: number, limit: number, offset: number }>} */
    async searchSkills(opts)                 { throw new Error('not implemented'); }
}