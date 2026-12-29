// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IUsageRepository — append-only store of UsageRecords (one per LLM call).
 *
 * Records are written in batches by UsageService (never on the request path)
 * and read through the usage API.
 *
 * Query filter (every field optional):
 *   { from, to,                      ISO timestamps, inclusive from / exclusive to
 *     username, accountId, tenantId, credentialId,
 *     adapterId, model, status, route, taskId, correlationId, agentName,
 *     limit,                         default 100, max 1000
 *     cursor }                       opaque, from a previous page's nextCursor
 * Results come newest first: { records: [...], nextCursor: string|null }.
 */
module.exports = class IUsageRepository {
    /** @param {object[]} records */
    async append(records) { throw new Error('not implemented'); }

    /** @returns {Promise<{ records: object[], nextCursor: string|null }>} */
    /**
     * Privacy erasure: replaces `username` by `alias` and drops captured content, keeping
     * tokens and cost (totals stay right). @returns {Promise<number|null>} records changed (null = unknown)
     */
    async anonymizeUser(username, alias) { throw new Error('not implemented'); }

    async query(filter) { throw new Error('not implemented'); }

    /** @returns {Promise<object|null>} */
    async get(id) { throw new Error('not implemented'); }

    /**
     * Aggregated usage (see application/core/usage/UsageSummary.js).
     * @param {object} filter - UsageSummary.normalize() output (filters + groupBy[])
     * @returns {Promise<{ groupBy: string[], rows: object[], truncated: boolean }>}
     */
    async summarize(filter) { throw new Error('not implemented'); }

    /** @returns {boolean} Whether query()/get() are supported (false for write-only sinks). */
    get readable() { return true; }
};
