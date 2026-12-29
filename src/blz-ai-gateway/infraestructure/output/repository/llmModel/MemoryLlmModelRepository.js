// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ILlmModelRepository = require('../../../../application/ports/persistence/ILlmModelRepository.js');

/**
 * MemoryLlmModelRepository — in-process ILlmModelRepository. Not shared across
 * gateway replicas: a model added on one pod is unknown to the others — use
 * the redis adapter in multi-replica deployments.
 */
class MemoryLlmModelRepository extends ILlmModelRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async list() { return [...this._store.values()].map(r => ({ ...r })); }

    async get(id) {
        const record = this._store.get(id);
        return record ? { ...record } : null;
    }

    async insert(record) {
        if (this._store.has(record.id)) return false;
        this._store.set(record.id, { ...record });
        return true;
    }

    async update(record) { this._store.set(record.id, { ...record }); }

    async delete(id) { this._store.delete(id); }
}

module.exports = MemoryLlmModelRepository;
