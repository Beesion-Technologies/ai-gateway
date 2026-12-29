// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IApprovalRepository = require('../../../../application/ports/persistence/IApprovalRepository.js');

/**
 * MemoryApprovalRepository — in-memory implementation of IApprovalRepository.
 * TTL is ignored. Suitable for dev and unit tests.
 */
class MemoryApprovalRepository extends IApprovalRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async save(approval) {
        const doc = { ...approval, status: 'pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        this._store.set(approval.id, doc);
        return doc;
    }

    async update(id, update) {
        const existing = await this.get(id);
        if (!existing) throw new Error(`Approval "${id}" not found`);
        const doc = { ...existing, ...update, updatedAt: new Date().toISOString() };
        this._store.set(id, doc);
        return doc;
    }

    async get(id) { return this._store.get(id) ?? null; }

    async getByTaskId(taskId) {
        for (const doc of this._store.values())
            if (doc.taskId === taskId && doc.status === 'pending') return doc;
        return null;
    }

    async listPending(approvedBy) {
        return [...this._store.values()]
            .filter(d => d.approvedBy === approvedBy && d.status === 'pending')
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    }

    async delete(id) { this._store.delete(id); }
}

module.exports = MemoryApprovalRepository;
