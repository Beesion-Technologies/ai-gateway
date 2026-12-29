// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Conversation memory stores (ConversationMemoryStage). Port contract:
 *   append(entries[])            — entries { key, sessionId, parentSessionId, username, seq, createdAt, role, message }
 *   last(key, n)                 — the last n entries of a conversation, chronological
 *   sessions({ username?, limit? }) — { sessionId, parentSessionId, username, messages, firstAt, lastAt } newest first
 *   deleteSession(key) · deleteByUser(username)  (right to erasure)
 */

class MemoryConversationMemoryRepository {
    constructor({ maxPerSession = 1000 } = {}) {
        this._byKey = new Map();
        this._max = maxPerSession;
    }

    async append(entries) {
        for (const e of entries) {
            if (!this._byKey.has(e.key)) this._byKey.set(e.key, []);
            const list = this._byKey.get(e.key);
            list.push({ ...e });
            if (list.length > this._max) list.shift();
        }
    }

    async last(key, n) {
        const list = this._byKey.get(key) ?? [];
        return n > 0 ? list.slice(-n) : [];
    }

    async sessions({ username = null, limit = 100 } = {}) {
        const out = [];
        for (const list of this._byKey.values()) {
            if (!list.length || (username && list[0].username !== username)) continue;
            out.push(summary(list[0], list.length, list[0].createdAt, list[list.length - 1].createdAt));
        }
        return out.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt))).slice(0, limit);
    }

    async deleteSession(key) { this._byKey.delete(key); }

    async deleteByUser(username) {
        let n = 0;
        for (const [k, list] of this._byKey) if (list[0]?.username === username) { n += list.length; this._byKey.delete(k); }
        return n;
    }
}

function summary(e, messages, firstAt, lastAt) {
    return { sessionId: e.sessionId, parentSessionId: e.parentSessionId ?? null, username: e.username ?? null, messages, firstAt, lastAt };
}

/** MongoDB: one document per message; index { key, seq }, optional TTL (retentionDays). */
class MongoDbConversationMemoryRepository {
    constructor(connection, collection, { retentionDays = null, mongo } = {}) {
        if (!collection) throw new Error('[MongoDbConversationMemoryRepository] collection is required');
        this._connection = connection;
        this._collection = collection;
        this._retentionDays = retentionDays;
        this._mongo = mongo ?? require('@beesionllc/commons').BlzMongodb;
        this._indexed = null;
    }

    _ensureIndexes() {
        if (!this._indexed) {
            const idx = (keys, opts) => this._mongo.mongodbCreateIndex(this._connection, this._collection, keys, opts).catch(() => {});
            this._indexed = Promise.all([
                idx({ key: 1, seq: -1 }),
                idx({ username: 1, createdAtDate: -1 }),
                ...(this._retentionDays ? [idx({ createdAtDate: 1 }, { expireAfterSeconds: Math.round(this._retentionDays * 86400) })] : []),
            ]);
        }
        return this._indexed;
    }

    async append(entries) {
        if (!entries.length) return;
        await this._ensureIndexes();
        await this._mongo.mongodbInsertMany(this._connection, this._collection, entries.map(e => ({ ...e, createdAtDate: new Date(e.createdAt) })));
    }

    async last(key, n) {
        if (!(n > 0)) return [];
        const rows = await this._mongo.mongodbFind(this._connection, this._collection, { key: { $eq: key } }, { sort: { seq: -1 }, limit: n });
        return rows.reverse().map(({ _id, createdAtDate, ...e }) => e);
    }

    async sessions({ username = null, limit = 100 } = {}) {
        const rows = await this._mongo.mongodbAggregate(this._connection, this._collection, [
            { $match: username ? { username: { $eq: username } } : {} },
            { $sort: { seq: 1 } },
            { $group: { _id: '$key', sessionId: { $first: '$sessionId' }, parentSessionId: { $first: '$parentSessionId' }, username: { $first: '$username' }, messages: { $sum: 1 }, firstAt: { $first: '$createdAt' }, lastAt: { $last: '$createdAt' } } },
            { $sort: { lastAt: -1 } },
            { $limit: Math.min(Number(limit) || 100, 1000) },
        ]);
        return rows.map(r => summary(r, r.messages, r.firstAt, r.lastAt));
    }

    async deleteSession(key) {
        await this._mongo.mongodbDeleteMany(this._connection, this._collection, { key: { $eq: key } });
    }

    async deleteByUser(username) {
        const r = await this._mongo.mongodbDeleteMany(this._connection, this._collection, { username: { $eq: username } });
        return r?.deletedCount ?? 0;
    }
}

module.exports = { MemoryConversationMemoryRepository, MongoDbConversationMemoryRepository };
