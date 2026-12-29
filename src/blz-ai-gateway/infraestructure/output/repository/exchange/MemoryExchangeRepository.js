// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IExchangeRepository = require('../../../../application/ports/persistence/IExchangeRepository.js');

/**
 * MemoryExchangeRepository — in-memory implementation of IExchangeRepository.
 * Suitable for dev and unit tests.
 */
class MemoryExchangeRepository extends IExchangeRepository {

    constructor() { super(); this._exch = new Map(); this._seq = 0; }
    set Connection(_) {}
    _id() { return `mem-${Date.now()}-${++this._seq}`; }

    async insert(entity) {
        const created = new Date().toISOString();
        const doc = { ...entity, id: entity.id ?? this._id(), created, lastModifiedAt: created };
        this._exch.set(doc.id, doc);
        return doc;
    }

    async get(id) { return this._exch.get(id) ?? null; }

    async update(id, patch = {}) {
        const current = this._exch.get(id);
        if (!current) {
            return null;
        }

        const lastModifiedAt = new Date().toISOString();
        const next = JSON.parse(JSON.stringify(current));
        const toSet = { ...(patch.$set || {}), lastModifiedAt };
        const toUnset = patch.$unset || {};

        Object.keys(toSet).forEach((path) => this._setByPath(next, path, toSet[path]));
        Object.keys(toUnset).forEach((path) => this._unsetByPath(next, path));

        this._exch.set(id, next);
        return next;
    }

    async remove(id, removedBy) {
        const current = this._exch.get(id);
        if (!current) throw new Error(`exchange with id ${id} not found`);
        const removedAt = new Date().toISOString();
        const next = { ...current, removed: true, removedAt, removedBy, lastModifiedAt: removedAt };
        this._exch.set(id, next);
        return next;
    }

    async purgeByConversation(conversationId) {
        let n = 0;
        for (const [id, e] of this._exch) if (e.conversationId === conversationId) { this._exch.delete(id); n++; }
        return n;
    }

    async listByConversation(conversationId) {
        return [...this._exch.values()].filter(e => e.conversationId === conversationId && !e.removed);
    }

    async removeAllByConversation(conversationId, removedBy, removedAt) {
        for (const [id, exchange] of this._exch) {
            if (exchange.conversationId === conversationId && !exchange.removed) {
                this._exch.set(id, { ...exchange, removed: true, removedAt, removedBy, lastModifiedAt: removedAt });
            }
        }
    }

    async search({ conversationId, order = 'asc', limit = 20, offset = 0 } = {}) {
        if (!conversationId) throw new Error('conversationId is required');
        let items = [...this._exch.values()].filter((e) => e.conversationId === conversationId && !e.removed);
        items = items.sort((a, b) => (a.created ?? '').localeCompare(b.created ?? ''));
        if (order === 'desc') items.reverse();
        const numericLimit = Number(limit) || 20;
        const numericOffset = Number(offset) || 0;
        return { items: items.slice(numericOffset, numericOffset + numericLimit), total: items.length, limit: numericLimit, offset: numericOffset };
    }

    _setByPath(target, path, value) {
        const segments = path.split('.');
        let ref = target;
        for (let i = 0; i < segments.length - 1; i++) {
            const segment = segments[i];
            if (typeof ref[segment] !== 'object' || ref[segment] === null) {
                ref[segment] = {};
            }
            ref = ref[segment];
        }
        ref[segments[segments.length - 1]] = value;
    }

    _unsetByPath(target, path) {
        const segments = path.split('.');
        let ref = target;
        for (let i = 0; i < segments.length - 1; i++) {
            ref = ref?.[segments[i]];
            if (!ref || typeof ref !== 'object') {
                return;
            }
        }
        delete ref[segments[segments.length - 1]];
    }
}

module.exports = MemoryExchangeRepository;
