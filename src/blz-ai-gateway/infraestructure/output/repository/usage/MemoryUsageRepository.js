// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IUsageRepository = require('../../../../application/ports/persistence/IUsageRepository.js');
const UsageQuery = require('../../../../application/core/usage/UsageQuery.js');
const UsageSummary = require('../../../../application/core/usage/UsageSummary.js');

/**
 * MemoryUsageRepository — in-process ring buffer (development and tests).
 * Keeps at most `maxRecords` (oldest dropped first); not shared across replicas.
 */
module.exports = class MemoryUsageRepository extends IUsageRepository {

    /** @param {object} [opts] - { maxRecords = 10000 } */
    constructor({ maxRecords = 10000 } = {}) {
        super();
        this._max = maxRecords;
        this._records = [];
    }

    async anonymizeUser(username, alias) {
        let n = 0;
        for (const r of this._records) if (r.username === username) { r.username = alias; r.content = null; n++; }
        return n;
    }

    async append(records) {
        for (const record of records) this._records.push({ ...record });
        if (this._records.length > this._max) this._records.splice(0, this._records.length - this._max);
    }

    async get(id) {
        const found = this._records.find(r => r.id === id);
        return found ? { ...found } : null;
    }

    async summarize(rawFilter = {}) {
        const filter = rawFilter.groupBy && Array.isArray(rawFilter.groupBy) ? rawFilter : UsageSummary.normalize(rawFilter);
        const matches = this._records.filter(r => this._matches(r, { ...filter, cursor: null }));
        return UsageSummary.result(UsageSummary.aggregate(matches, filter.groupBy), filter.groupBy);
    }

    _matches(r, filter) {
        if (filter.from && r.timestamp < filter.from) return false;
        if (filter.to && r.timestamp >= filter.to) return false;
        for (const field of UsageQuery.FILTER_FIELDS) {
            if (filter[field] !== undefined && r[field] !== filter[field]) return false;
        }
        if (!UsageQuery.matchesExtra(r, filter)) return false;
        return true;
    }

    async query(rawFilter = {}) {
        const filter = UsageQuery.normalize(rawFilter);
        const matches = this._records.filter(r => {
            if (filter.from && r.timestamp < filter.from) return false;
            if (filter.to && r.timestamp >= filter.to) return false;
            for (const field of UsageQuery.FILTER_FIELDS) {
                if (filter[field] !== undefined && r[field] !== filter[field]) return false;
            }
            if (!UsageQuery.matchesExtra(r, filter)) return false;
            if (filter.cursor && UsageQuery.compare(r, { timestamp: filter.cursor.timestamp, id: filter.cursor.id }) <= 0) return false;
            return true;
        }).sort(UsageQuery.compare);

        const page = matches.slice(0, filter.limit).map(r => ({ ...r }));
        const nextCursor = matches.length > filter.limit ? UsageQuery.encodeCursor(page[page.length - 1]) : null;
        return { records: page, nextCursor };
    }

    /** Tests/diagnostics. */
    get size() {
        return this._records.length;
    }
};
