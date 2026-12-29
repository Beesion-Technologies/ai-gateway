// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISessionRepository = require('../../../../application/ports/persistence/ISessionRepository.js');

/**
 * MemorySessionRepository — in-memory implementation of ISessionRepository.
 * TTL is ignored. Suitable for dev and unit tests.
 */
class MemorySessionRepository extends ISessionRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async save(session, _ttl) {
        const now = new Date().toISOString();
        const record = {
            id: session.id, role: session.role ?? '*', logLevel: session.logLevel ?? 'info',
            clientCapabilities: session.clientCapabilities ?? {}, subscriptions: [],
            status: 'active', createdAt: now, updatedAt: now,
        };
        this._store.set(session.id, record);
        return record;
    }

    async get(id) { return this._store.get(id) ?? null; }
    async setLogLevel(id, level, _ttl) { return this._patch(id, { logLevel: level }); }

    async addSubscription(id, uri, _ttl) {
        const s = await this._require(id);
        if (!s.subscriptions.includes(uri)) s.subscriptions.push(uri);
        s.updatedAt = new Date().toISOString();
        this._store.set(id, s); return s;
    }

    async removeSubscription(id, uri, _ttl) {
        const s = await this._require(id);
        s.subscriptions = s.subscriptions.filter(u => u !== uri);
        s.updatedAt = new Date().toISOString();
        this._store.set(id, s); return s;
    }

    async touch(id, _ttl)      { return this._patch(id, {}); }
    async markClosed(id, _ttl) { return this._patch(id, { status: 'closed' }); }
    async delete(id)           { this._store.delete(id); }

    async _patch(id, fields) {
        const s = await this._require(id);
        Object.assign(s, fields); s.updatedAt = new Date().toISOString();
        this._store.set(id, s); return s;
    }

    async _require(id) {
        const s = this._store.get(id);
        if (!s) throw new Error(`Session ${id} not found`);
        return { ...s };
    }
}

module.exports = MemorySessionRepository;
