// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISecureDataVaultRepository = require('../../../../application/ports/persistence/ISecureDataVaultRepository.js');

/**
 * MemorySecureDataVaultRepository — in-process ISecureDataVaultRepository.
 * Entries expire after their TTL. Not shared across gateway replicas: turns of
 * the same task landing on different pods won't see each other's mappings —
 * use the redis adapter in multi-replica deployments.
 */
class MemorySecureDataVaultRepository extends ISecureDataVaultRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async get(scopeId) {
        const entry = this._store.get(scopeId);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) { this._store.delete(scopeId); return null; }
        return entry.payload;
    }

    async save(scopeId, payload, ttlSeconds) {
        const now = Date.now();
        if (now >= (this._nextSweep ?? 0)) {
            this._nextSweep = now + 60000;
            for (const [id, e] of this._store) if (e.expiresAt <= now) this._store.delete(id);
        }
        this._store.set(scopeId, { payload, expiresAt: now + ttlSeconds * 1000 });
    }

    async delete(scopeId) { this._store.delete(scopeId); }
}

module.exports = MemorySecureDataVaultRepository;
