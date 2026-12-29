// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IAuditRepository — append-only store of administrative events.
 * No update or delete on purpose.
 */
module.exports = class IAuditRepository {
    /** @param {object[]} events */
    async append(events) { throw new Error('not implemented'); }
    /** @returns {Promise<{ events: object[] }>} newest first */
    async query(filter) { throw new Error('not implemented'); }
    /** Messaging-only stores can't be read back. */
    get readable() { return true; }
    async close() {}
};
