// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis = require('@beesionllc/commons').BlzRedis;
const ISecureDataVaultRepository = require('../../../../application/ports/persistence/ISecureDataVaultRepository.js');

/**
 * RedisSecureDataVaultRepository — Redis implementation of ISecureDataVaultRepository.
 *
 * Key schema: {prefix}{scopeId} → ciphertext (SETEX, expires after ttlSeconds).
 * Only ever stores what SecureDataGuard hands it, which is already encrypted.
 */
module.exports = class RedisSecureDataVaultRepository extends ISecureDataVaultRepository {

    /**
     * @param {object} [connection={}] - { host, port, password?, tls? }
     * @param {string} prefix
     */
    constructor(connection = {}, prefix) {
        super();
        if (!prefix) throw new Error('[RedisSecureDataVaultRepository] prefix is required');
        this._connection = connection;
        this._prefix = prefix;
    }

    set Connection(connection) { this._connection = connection; }

    async get(scopeId) {
        return (await BlzRedis.redisGet(this._connection, this._key(scopeId))) ?? null;
    }

    async save(scopeId, payload, ttlSeconds) {
        await BlzRedis.redisSetex(this._connection, this._key(scopeId), ttlSeconds, payload);
    }

    async delete(scopeId) {
        await BlzRedis.redisDel(this._connection, this._key(scopeId));
    }

    _key(scopeId) { return `${this._prefix}${scopeId}`; }
};
