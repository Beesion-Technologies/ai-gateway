// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IExchangeTraceRepository = require('../../../../application/ports/persistence/IExchangeTraceRepository.js');

/**
 * MemoryExchangeTraceRepository — in-memory implementation of IExchangeTraceRepository.
 * Suitable for dev and unit tests.
 */
class MemoryExchangeTraceRepository extends IExchangeTraceRepository {

    constructor() { super(); this._store = new Map(); this._seq = 0; }
    set Connection(_) {}
    _id() { return `mem-${Date.now()}-${++this._seq}`; }

    async save(entity) {
        if (!entity?.exchangeId) throw new Error('exchangeId is required');
        const existing = this._store.get(entity.exchangeId);
        const lastModifiedAt = new Date().toISOString();
        const doc = {
            id: existing?.id ?? this._id(),
            exchangeId: entity.exchangeId,
            conversationId: entity.conversationId ?? null,
            taskId: entity.taskId ?? null,
            trace: entity.trace,
            created: existing?.created ?? lastModifiedAt,
            lastModifiedAt,
        };
        this._store.set(entity.exchangeId, doc);
        return doc;
    }

    async get(exchangeId) { return this._store.get(exchangeId) ?? null; }

    async listByConversationId(conversationId) {
        return [...this._store.values()].filter((t) => t.conversationId === conversationId);
    }

    async listByTaskId(taskId) {
        return [...this._store.values()].filter((t) => t.taskId === taskId);
    }

    async remove(exchangeId) {
        const existing = this._store.get(exchangeId);
        if (!existing) throw new Error(`exchange trace with exchangeId ${exchangeId} not found`);
        this._store.delete(exchangeId);
        return existing;
    }
}

module.exports = MemoryExchangeTraceRepository;
