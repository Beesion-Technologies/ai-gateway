// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IConversationRepository = require('../../../../application/ports/persistence/IConversationRepository.js');
const LikeMatcher             = require('../../../../application/helper/LikeMatcher.js');

/**
 * MemoryConversationRepository — in-memory implementation of IConversationRepository.
 * Manages only conversations — exchanges live in their own IExchangeRepository.
 * Suitable for dev and unit tests.
 */
class MemoryConversationRepository extends IConversationRepository {

    constructor() {
        super(); this._convs = new Map(); this._seq = 0;
    }
    set Connection(_) {}
    _id() { return `mem-${Date.now()}-${++this._seq}`; }

    async create(username, agentId, promptTypeId, code) {
        const created = new Date().toISOString();
        const conv = { id: this._id(), code: code ?? null, createdBy: username, created, lastModifiedAt: created, promptTypeId, agentId };
        this._convs.set(conv.id, conv);
        return conv;
    }

    async get(id) {
        const conv = this._convs.get(id);
        if (!conv) throw new Error(`conversation with id ${id} not found`);
        return { ...conv };
    }

    async getByCode(code) {
        const conv = [...this._convs.values()].find(c => c.code === code);
        return conv ? { ...conv } : null;
    }

    async list(filter = {}) {
        return [...this._convs.values()].filter(c => !filter.createdBy || c.createdBy === filter.createdBy);
    }

    async touchLastModified(id, lastModifiedAt) {
        if (!this._convs.has(id)) return;
        this._convs.set(id, { ...this._convs.get(id), lastModifiedAt });
    }

    async purge(id) { this._convs.delete(id); }

    async removeConversation(id, removedBy) {
        const conv = this._convs.get(id);
        if (!conv) throw new Error(`conversation with id ${id} not found`);
        const removedAt = new Date().toISOString();
        const next = { ...conv, removed: true, removedAt, removedBy, lastModifiedAt: removedAt };
        this._convs.set(id, next);
        return { ...next };
    }

    async searchConversations({ code, limit = 20, offset = 0 } = {}) {
        let items = [...this._convs.values()];
        if (code) {
            const matches = LikeMatcher.toPredicate(code);
            items = items.filter((c) => matches(c.code));
        }
        items = items.sort((a, b) => (b.lastModifiedAt ?? '').localeCompare(a.lastModifiedAt ?? ''));
        const numericLimit = Number(limit) || 20;
        const numericOffset = Number(offset) || 0;
        return { items: items.slice(numericOffset, numericOffset + numericLimit), total: items.length, limit: numericLimit, offset: numericOffset };
    }
}

module.exports = MemoryConversationRepository;
