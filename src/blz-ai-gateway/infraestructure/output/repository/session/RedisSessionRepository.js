// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis           = require('@beesionllc/commons').BlzRedis;
const BlzDatetimes       = require('@beesionllc/commons').BlzDatetimes;
const ISessionRepository = require('../../../../application/ports/persistence/ISessionRepository.js');

const DEFAULT_TTL        = 3600;
const DEFAULT_TTL_CLOSED = 300;

/**
 * RedisSessionRepository — Redis implementation of ISessionRepository.
 * Renamed from McpSessionRepository. Identical behaviour.
 */
module.exports = class RedisSessionRepository extends ISessionRepository {

    /**
     * @param {object} [connection={}]
     * @param {string} [connection.host]     - Redis host
     * @param {number} [connection.port]     - Redis port
     * @param {string} [connection.password] - Redis password (optional)
     * @param {boolean}[connection.tls]      - Enable TLS (optional)
     */
    constructor(connection = {}, prefix) {
        super();
        this._connection = connection;
        if (!prefix) throw new Error('[RedisSessionRepository] prefix is required');
        this._prefix = prefix;
    }

    set Connection(connection) { this._connection = connection; }

    async save(session, ttl = DEFAULT_TTL) {
        const now    = BlzDatetimes.now();
        const record = {
            id: session.id, role: session.role || '*', logLevel: session.logLevel || 'info',
            clientCapabilities: session.clientCapabilities || {}, subscriptions: [],
            status: 'active', createdAt: now, updatedAt: now,
        };
        await this._set(record, ttl);
        return record;
    }

    async get(sessionId) {
        const raw = await BlzRedis.redisGet(this._connection, this._key(sessionId));
        return raw ? JSON.parse(raw) : null;
    }

    async setLogLevel(sessionId, logLevel, ttl = DEFAULT_TTL) {
        return this._patch(sessionId, { logLevel }, ttl);
    }

    async addSubscription(sessionId, uri, ttl = DEFAULT_TTL) {
        const session = await this.get(sessionId);
        if (!session) throw new Error(`Session ${sessionId} not found`);
        if (!session.subscriptions.includes(uri)) session.subscriptions.push(uri);
        session.updatedAt = BlzDatetimes.now();
        await this._set(session, ttl);
        return session;
    }

    async removeSubscription(sessionId, uri, ttl = DEFAULT_TTL) {
        const session = await this.get(sessionId);
        if (!session) throw new Error(`Session ${sessionId} not found`);
        session.subscriptions = session.subscriptions.filter(u => u !== uri);
        session.updatedAt     = BlzDatetimes.now();
        await this._set(session, ttl);
        return session;
    }

    async touch(sessionId, ttl = DEFAULT_TTL) {
        const session = await this.get(sessionId);
        if (!session) return null;
        session.updatedAt = BlzDatetimes.now();
        await this._set(session, ttl);
        return session;
    }

    async markClosed(sessionId, ttl = DEFAULT_TTL_CLOSED) {
        return this._patch(sessionId, { status: 'closed' }, ttl);
    }

    async delete(sessionId) {
        await BlzRedis.redisDel(this._connection, this._key(sessionId));
    }

    async _patch(sessionId, fields, ttl) {
        const session = await this.get(sessionId);
        if (!session) throw new Error(`Session ${sessionId} not found`);
        Object.assign(session, fields);
        session.updatedAt = BlzDatetimes.now();
        await this._set(session, ttl);
        return session;
    }

    async _set(session, ttl) {
        const key = this._key(session.id), value = JSON.stringify(session);
        if (ttl) await BlzRedis.redisSetex(this._connection, key, ttl, value);
        else     await BlzRedis.redisSet(this._connection, key, value);
    }

    _key(sessionId) { return `${this._prefix}${sessionId}`; }
};