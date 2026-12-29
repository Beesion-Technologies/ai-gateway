// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IPriceRepository — model prices added at runtime (persistence.usecases.llmPrice),
 * on top of the ones declared in each adapter's card. Append-only: a price
 * change is a new record with a later effectiveFrom, so past costs can always
 * be explained by the price in effect when they happened.
 *
 * Record: { adapterId, model, price: { currency, input, output, cacheWrite?, cacheRead? },
 *           effectiveFrom (ISO), updatedAt (ISO), updatedBy }
 */
module.exports = class IPriceRepository {
    set Connection(_) {}
    async init() {}
    /** @returns {Promise<object[]>} every record */
    async list() { throw new Error('not implemented'); }
    /** @returns {Promise<boolean>} false when a record with the same adapterId+model+effectiveFrom exists (atomic) */
    async insert(record) { throw new Error('not implemented'); }
    /** Removes one record (only prices not yet in effect are ever removed — see PriceCatalog.retirePrice). @returns {Promise<boolean>} */
    async remove(record) { throw new Error('not implemented'); }

    /** Unique key of a record. */
    static key(record) {
        return `${record.adapterId}|${record.model}|${record.effectiveFrom}`;
    }
};
