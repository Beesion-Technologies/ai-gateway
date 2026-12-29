// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const BlzMongodb = require('@beesionllc/commons').BlzMongodb;

module.exports = class McpEntityRepository {

  /**
   * @param {string} collection       - MongoDB collection name
   * @param {object} [connection={}]
   * @param {string} [connection.uri] - MongoDB connection URI
   * @param {string} [connection.db]  - Database name
   */
  constructor(collection, connection = {}) {
    this._collection = collection;
    this._connection = connection;
  }

  set Connection(connection) { this._connection = connection; }

  /**
   * @param {string} name
   * @param {object} [options]
   * @param {object} [options.projection] - MongoDB projection, to read only some fields
   *                                        (a service document carries its whole OpenAPI spec).
   */
  async get(name, { projection } = {}) {
    return BlzMongodb.mongodbFindOne(this._connection, this._collection, { name }, projection ? { projection } : undefined);
  }

  async exists(name) {
    const count = await BlzMongodb.mongodbCount(this._connection, this._collection, { name });
    return count > 0;
  }

  async list({ cursor = null } = {}) {
    const pageSize = 100;
    const sortOrder = { name: 1 };

    // Use 'name' as cursor field — it's always a string and unique per tool
    const cursorFilter = cursor
      ? { name: { $gt: this.decodeCursor(cursor) } }
      : {};

    const enabledFilter = { enabled: { $eq: true } };

    const deletedFilter = { deleted: { $ne: true } };

    const query = { ...cursorFilter, ...enabledFilter, ...deletedFilter };

    const result = await BlzMongodb.mongodbFind(
      this._connection, this._collection, query,
      { sort: sortOrder, limit: pageSize + 1 }
    );

    const hasMore = result.length > pageSize;
    const records = hasMore ? result.slice(0, pageSize) : result;
    const nextCursor = hasMore
      ? this.encodeCursor(records[records.length - 1].name)
      : null;

    return { records, nextCursor };
  }

  /**
   * Encodes a string value to an opaque base64 cursor.
   * @param {string} value
   * @returns {string}
   */
  encodeCursor(value) {
    return Buffer.from(String(value)).toString('base64');
  }

  /**
   * Decodes a base64 cursor back to the original string value.
   * @param {string} cursor
   * @returns {string}
   */
  decodeCursor(cursor) {
    try {
      return Buffer.from(cursor, 'base64').toString('utf8');
    } catch {
      throw new Error('Invalid cursor');
    }
  }

  async save(item) {
    const { _id, ...itemToSet } = item;  // leaves _id out of $set
    await BlzMongodb.mongodbUpdateOne(
      this._connection, this._collection,
      { name: item.name },
      { $set: itemToSet },
      { upsert: true }
    );
  }

  async delete(name) {
    await BlzMongodb.mongodbDeleteOne(this._connection, this._collection, { name });
  }

  async deleteByGroup(groupName) {
    await BlzMongodb.mongodbDeleteMany(this._connection, this._collection, { groupName });
  }

  async saveMany(items = []) {
    if (!items.length) return;
    const ops = items.map(item => {
      const { _id, ...itemToSet } = item;  // leaves _id out of $set
      return {
        updateOne: {
          filter: { name: item.name },
          update: { $set: itemToSet },
          upsert: true
        }
      };
    });
    if (!ops.length) return;
    return await BlzMongodb.mongodbBulkWrite(this._connection, this._collection, ops);
  }


  async search({ groupName, name, description, tags, enabled, limit = 20, offset = 0, view } = {}) {
    const query = this._buildSearchQuery({ groupName, name, description, tags, enabled });
    const projection = this._buildProjection(view);
    const [items, total] = await Promise.all([
      BlzMongodb.mongodbFind(
        this._connection, this._collection, query,
        { sort: { name: 1 }, limit, skip: offset, projection }
      ),
      BlzMongodb.mongodbCountDocuments(this._connection, this._collection, query)
    ]);
    return { items, total, limit, offset };
  }

  // ─── Private ───────────────────────────────────────────────────────────────

  _buildSearchQuery({ groupName, name, description, tags, enabled } = {}) {
    const query = {};
    if (groupName) query.groupName = { $eq: groupName };
    if (name) query.name = { $regex: name, $options: 'i' };
    if (description) query.description = { $regex: description, $options: 'i' };
    if (tags?.length) query.tags = { $all: tags };
    if (enabled !== undefined) query.enabled = { $eq: enabled };
    const deletedFilter = { deleted: { $ne: true } };
    return { ...query, ...deletedFilter };
  }

  /**
   * Builds a MongoDB projection from the view parameter.
   * @param {'simple'|undefined} view
   * @returns {object|undefined}
   */
  _buildProjection(view) {
    if (view === 'simple') return { _id: 0, name: 1, description: 1, enabled: 1 };
    return undefined;
  }
};