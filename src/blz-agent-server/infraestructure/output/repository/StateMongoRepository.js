// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb        = require('@beesionllc/commons').BlzMongodb;
const IStateRepository  = require('../../../application/port/IStateRepository');

module.exports = class StateMongoRepository extends IStateRepository {

  constructor({collection, connection = null}) {
    super();
    if (!collection) throw new Error('[StateMongoRepository] collection is required');
    this._collection = collection;
    this._connection = connection;
  }

  set Connection(connection) { this._connection = connection; }

  async get(id) {
    const doc = await BlzMongodb.mongodbFindOne(
      this._connection,
      this._collection,
      { _id: { $eq: id } }
    );
    if (!doc) return null;
    const { _id, expiresAt, ...state } = doc;
    return state;
  }

  async set(id, state, ttl) {
    const doc = {
      ...state,
      // TTL managed via a date field — requires a TTL index on expiresAt in Mongo:
      // db.conversation_state.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      ...(ttl ? { expiresAt: new Date(Date.now() + ttl * 1000) } : {}),
    };
    const { _id, ...docToSet } = doc;
    await BlzMongodb.mongodbUpdateOne(
      this._connection,
      this._collection,
      { _id: { $eq: id } },
      { $set: docToSet },
      { upsert: true }
    );
  }

  async delete(id) {
    await BlzMongodb.mongodbDeleteOne(
      this._connection,
      this._collection,
      { _id: { $eq: id } }
    );
  }
};