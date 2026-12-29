// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * InMemoryEntityRepository — same method surface as McpRestServer's Mongo-backed
 * McpEntityRepository (get/list/save/saveMany/delete/deleteByGroup/search), backed
 * by a plain Map instead of a database.
 *
 * Used to embed a McpRestServer instance directly inside a generated system's own
 * process (microservice/BFF/process-engine), where tools are re-derived from that
 * process's own in-memory swagger doc on every startup — so nothing needs to survive
 * a restart, and standing up Mongo/Redis just to hold a single service's own tool
 * list would be pure overhead.
 */
module.exports = class InMemoryEntityRepository {

  /**
   * @param {object} [opts]
   * @param {string} [opts.key='name'] - Field the items are stored by ('uri' for resources).
   */
  constructor({ key = 'name' } = {}) {
    this._key = key;
    this._items = new Map();
  }

  /** McpRestServer.getResource(uri) — the resource with that uri. */
  async getResource(uri) {
    for (const item of this._items.values()) if (item.uri === uri) return item;
    return null;
  }

  async get(name) {
    return this._items.get(name) || null;
  }

  async list({ cursor = null } = {}) {
    const pageSize = 100;
    const all = [...this._items.values()]
      .filter(item => item.enabled !== false && item.deleted !== true)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const startIndex = cursor ? all.findIndex(item => item.name === this.decodeCursor(cursor)) + 1 : 0;
    const page = all.slice(startIndex, startIndex + pageSize);
    const hasMore = startIndex + pageSize < all.length;

    return {
      records: page,
      nextCursor: hasMore ? this.encodeCursor(page[page.length - 1].name) : null
    };
  }

  encodeCursor(value) {
    return Buffer.from(String(value)).toString('base64');
  }

  decodeCursor(cursor) {
    try {
      return Buffer.from(cursor, 'base64').toString('utf8');
    } catch {
      throw new Error('Invalid cursor');
    }
  }

  async save(item) {
    this._items.set(item[this._key], { ...item });
  }

  async saveMany(items = []) {
    for (const item of items) this._items.set(item[this._key], { ...item });
  }

  async delete(name) {
    this._items.delete(name);
  }

  async deleteByGroup(groupName) {
    for (const [name, item] of this._items) {
      if (item.groupName === groupName) this._items.delete(name);
    }
  }

  async search({ groupName, name, description, tags, enabled, limit = 20, offset = 0, view } = {}) {
    let items = [...this._items.values()].filter(item => item.deleted !== true);
    if (groupName) items = items.filter(item => item.groupName === groupName);
    if (name) items = items.filter(item => item.name?.toLowerCase().includes(name.toLowerCase()));
    if (description) items = items.filter(item => item.description?.toLowerCase().includes(description.toLowerCase()));
    if (tags?.length) items = items.filter(item => tags.every(tag => item.tags?.includes(tag)));
    if (enabled !== undefined) items = items.filter(item => item.enabled === enabled);

    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const total = items.length;
    const page = items.slice(offset, offset + limit);
    const projected = view === 'simple' ? page.map(({ name, description, enabled }) => ({ name, description, enabled })) : page;
    return { items: projected, total, limit, offset };
  }
};
