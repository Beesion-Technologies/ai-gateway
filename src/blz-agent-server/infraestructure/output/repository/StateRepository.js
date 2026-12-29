// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzRedis          = require('@beesionllc/commons').BlzRedis;
const IStateRepository  = require('../../../application/port/IStateRepository');

module.exports = class StateRedisRepository extends IStateRepository {

  /**
   * @param {object} [connection={}]
   * @param {string} [connection.host]     - Redis host
   * @param {number} [connection.port]     - Redis port
   * @param {string} [connection.password] - Redis password (optional)
   * @param {boolean}[connection.tls]      - Enable TLS (optional)
   * @param {string} connection.prefix            - Key prefix e.g. 'agent:state:'
   */
  constructor({ prefix = 'state', ...connection } = {}) {
    super();
    this._prefix     = prefix;
    this._connection = connection;
  }

  set Connection(connection) { this._connection = connection; }

  _key(id) { return `${this._prefix}:${id}`; }

  async get(id) {
    const raw = await BlzRedis.redisGet(this._connection, this._key(id));
    return raw ? JSON.parse(raw) : null;
  }

  async set(id, state, ttl) {
    const value = JSON.stringify(state);
    if (ttl) {
      await BlzRedis.redisSetex(this._connection, this._key(id), ttl, value);
    } else {
      await BlzRedis.redisSet(this._connection, this._key(id), value);
    }
  }

  async delete(id) {
    await BlzRedis.redisDel(this._connection, this._key(id));
  }
};