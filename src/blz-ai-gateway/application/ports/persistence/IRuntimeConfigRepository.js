// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IRuntimeConfigRepository — config sections edited at runtime, shared by
 * every replica. A record: { section, value, version, updatedAt, updatedBy, deleted?, history? }.
 */
module.exports = class IRuntimeConfigRepository {
    /** @returns {Promise<object[]>} every stored section */
    async list() { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async get(section) { throw new Error('not implemented'); }
    /** @returns {Promise<void>} */
    async set(record) { throw new Error('not implemented'); }
    /** @returns {Promise<void>} */
    async delete(section) { throw new Error('not implemented'); }
    /**
     * Saves the record only if the stored version is still `expectedVersion` (0 = nothing stored),
     * atomically — two admins editing the same section can't overwrite each other.
     * Default (custom repositories): get + set, not atomic.
     * @returns {Promise<boolean>} false when another write got there first
     */
    async setIf(record, expectedVersion) {
        const current = await this.get(record.section);
        if ((current?.version ?? 0) !== expectedVersion) return false;
        await this.set(record);
        return true;
    }
    async close() {}
};
