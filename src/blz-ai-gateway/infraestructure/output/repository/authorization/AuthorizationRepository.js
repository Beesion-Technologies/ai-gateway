// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const MongoDbDocumentRepository = require('../document/MongoDbDocumentRepository.js');
const MemoryDocumentRepository = require('../document/MemoryDocumentRepository.js');

/**
 * AuthorizationRepository — persists permissions and roles.
 *
 * Delegates to an IDocumentRepository per kind: MongoDbDocumentRepository
 * (`adapter: mongodb`, default) or MemoryDocumentRepository (`adapter: memory`
 * — dev/tests, not shared across replicas, lost on restart).
 * No technology-specific code here — the domain concept is the focus.
 */
module.exports = class AuthorizationRepository {

    /**
     * @param {object} [opts={}]
     * @param {string} opts.prefix             - Collection name prefix e.g. 'A2A' → 'A2APermissions', 'A2ARoles'
     * @param {object} [opts.connection={}]   - MongoDB connection config { uri, db }
     * @param {'mongodb'|'memory'} [opts.adapter='mongodb']
     */
    constructor({ prefix, connection = {}, adapter = 'mongodb' } = {}) {
        if (!prefix) throw new Error('[AuthorizationRepository] prefix is required');
        const kind = String(adapter).toLowerCase();
        if (kind === 'memory') {
            this._permissions = new MemoryDocumentRepository();
            this._roles       = new MemoryDocumentRepository();
        } else if (kind === 'mongodb') {
            // Permissions/roles carry no `annotations.enabled` (that is an MCP tool
            // flag), so list() must not filter on it — otherwise it is always empty.
            this._permissions = new MongoDbDocumentRepository(`${prefix}Permissions`, connection, { enabledOnly: false });
            this._roles       = new MongoDbDocumentRepository(`${prefix}Roles`,       connection, { enabledOnly: false });
        } else {
            throw new Error(`[AuthorizationRepository] Unknown adapter "${adapter}". Available: mongodb, memory`);
        }
    }

    set Connection(connection) {
        this._permissions.Connection = connection;
        this._roles.Connection       = connection;
    }

    // ─── Permissions ───────────────────────────────────────────────────────────

    async getPermission(name)       { return this._permissions.get(name); }
    async getPermissions(names)     { return this._permissions.getMany(names); }
    async listPermissions(opts)     { return this._permissions.list(opts); }
    async existsPermission(name)    { return this._permissions.exists(name); }
    async savePermission(perm)      { return this._permissions.save(perm); }
    async deletePermission(name)    { return this._permissions.remove(name); }
    async searchPermissions(filter) { return this._permissions.search(filter); }

    // ─── Roles ─────────────────────────────────────────────────────────────────

    async getRole(name)    { return this._roles.get(name); }
    async getRoles(names)  { return this._roles.getMany(names); }
    async listRoles()      { return this._roles.list(); }
    async existsRole(name) { return this._roles.exists(name); }
    async saveRole(role)   { return this._roles.save(role); }
    async deleteRole(name) { return this._roles.remove(name); }
    async searchRoles(filter) { return this._roles.search(filter); }

    // ─── Hydration ─────────────────────────────────────────────────────────────

    async hydrate() {
        await Promise.all([this._permissions.list(), this._roles.list()]);
    }
};