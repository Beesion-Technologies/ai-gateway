// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis            = require('@blazedpath/commons').BlzRedis;
const IApprovalRepository = require('../../../../application/ports/persistence/IApprovalRepository.js');

/**
 * RedisApprovalRepository — Redis implementation of IApprovalRepository.
 *
 * Same shape as the other Redis repositories (RedisTraceRepository,
 * RedisSessionRepository…): it holds the connection *config* and goes through
 * BlzRedis, which owns the client. `Connection` replaces that config (it is what
 * AiGateway.setPersistConnections assigns), it is never a raw client.
 *
 * Key schema:  {prefix}{approvalId}               → approval document (JSON string)
 * Index key:   {prefix}pending:{approvedBy}       → hash, one field per pending approval id
 * TTL: 7 days by default, on both.
 */
module.exports = class RedisApprovalRepository extends IApprovalRepository {

    /**
     * @param {object} [connection={}]      - blz-redis connection config (host, port, password, tls…)
     * @param {string} prefix               - key prefix, e.g. "gw:approvals:"
     * @param {object} [opts]
     * @param {number} [opts.ttl=604800]    - seconds an approval (and its index entry) lives
     */
    constructor(connection = {}, prefix, { ttl = 604800 } = {}) {
        super();
        if (!prefix) throw new Error('[RedisApprovalRepository] prefix is required');
        this._connection = connection;
        this._prefix     = prefix;
        this._ttl        = ttl;
    }

    set Connection(connection) { this._connection = connection; }

    async save(approval) {
        const now = new Date().toISOString();
        const doc = { ...approval, status: 'pending', createdAt: now, updatedAt: now };
        await BlzRedis.redisSetex(this._connection, this._key(approval.id), this._ttl, JSON.stringify(doc));
        await BlzRedis.redisHset(this._connection, this._indexKey(approval.approvedBy), approval.id, now);
        await BlzRedis.redisExpire(this._connection, this._indexKey(approval.approvedBy), this._ttl);
        return doc;
    }

    async update(id, update) {
        const existing = await this.get(id);
        if (!existing) throw new Error(`Approval "${id}" not found`);
        const doc = { ...existing, ...update, updatedAt: new Date().toISOString() };
        await BlzRedis.redisSetex(this._connection, this._key(id), this._ttl, JSON.stringify(doc));
        if (doc.status !== 'pending')
            await BlzRedis.redisHdel(this._connection, this._indexKey(existing.approvedBy), id);
        return doc;
    }

    async get(id) {
        const raw = await BlzRedis.redisGet(this._connection, this._key(id));
        return raw ? JSON.parse(raw) : null;
    }

    async listPending(approvedBy) {
        const ids = await BlzRedis.redisHkeys(this._connection, this._indexKey(approvedBy));
        if (!ids?.length) return [];
        const entries = await Promise.all(ids.map(id => this.get(id)));
        return entries.filter(e => e?.status === 'pending')
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    }

    async getByTaskId(taskId) {
        const keys = await BlzRedis.redisKeys(this._connection, `${this._prefix}*`);
        const indexPrefix = `${this._prefix}pending:`;
        for (const key of keys) {
            // The pending index hashes share the prefix; they are not approval documents.
            if (key.startsWith(indexPrefix)) continue;
            const raw = await BlzRedis.redisGet(this._connection, key);
            if (!raw) continue;
            const doc = JSON.parse(raw);
            if (doc.taskId === taskId && doc.status === 'pending') return doc;
        }
        return null;
    }

    async delete(id) {
        const existing = await this.get(id);
        if (existing) await BlzRedis.redisHdel(this._connection, this._indexKey(existing.approvedBy), id);
        await BlzRedis.redisDel(this._connection, this._key(id));
    }

    _key(id)              { return `${this._prefix}${id}`; }
    _indexKey(approvedBy) { return `${this._prefix}pending:${approvedBy}`; }
};
