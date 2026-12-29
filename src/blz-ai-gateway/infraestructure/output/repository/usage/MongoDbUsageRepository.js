// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzMongodb = require('@beesionllc/commons').BlzMongodb;
const IUsageRepository = require('../../../../application/ports/persistence/IUsageRepository.js');
const UsageQuery = require('../../../../application/core/usage/UsageQuery.js');
const UsageSummary = require('../../../../application/core/usage/UsageSummary.js');
const log = require('../../../../application/helper/Log.js').get('MongoDbUsageRepository');

/**
 * MongoDbUsageRepository — usage records in a MongoDB collection, through the
 * same `persistence.connections.mongodb` every other Mongo usecase uses.
 *
 * Good for moderate volumes and for querying record by record; for
 * aggregations over months of traffic (cost per tenant, dashboards) prefer
 * the `clickhouse` adapter.
 *
 * init() creates the indexes (newest-first paging, per user, per tenant) and a
 * TTL index on `createdAt` that expires records after `retentionDays`.
 *
 *   persistence.usecases.usage:
 *     adapter:       mongodb
 *     collection:    GatewayUsage
 *     retentionDays: 90
 */
module.exports = class MongoDbUsageRepository extends IUsageRepository {

    constructor(connection = {}, collection, { retentionDays = 90 } = {}) {
        super();
        if (!collection) throw new Error('[MongoDbUsageRepository] collection is required');
        if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error('[MongoDbUsageRepository] retentionDays must be a positive integer');
        this.connection = connection;
        this._collection = collection;
        this._retentionSeconds = retentionDays * 86400;
    }

    set Connection(connection) { this.connection = connection; }

    async init() {
        const indexes = [
            [{ timestamp: -1, id: -1 }, {}],
            [{ username: 1, timestamp: -1 }, {}],
            [{ tenantId: 1, timestamp: -1 }, {}],
            [{ id: 1 }, { unique: true }],
            [{ createdAt: 1 }, { expireAfterSeconds: this._retentionSeconds }],
        ];
        for (const [spec, options] of indexes) {
            try {
                await BlzMongodb.mongodbCreateIndex(this.connection, this._collection, spec, options);
            } catch (err) {
                log.warn(`could not create index ${JSON.stringify(spec)} on ${this._collection}: ${err.message}`);
            }
        }
        return this;
    }

    async anonymizeUser(username, alias) {
        const r = await BlzMongodb.mongodbUpdateMany(this.connection, this._collection, { username: { $eq: username } }, { $set: { username: alias, content: null } });
        return r?.modifiedCount ?? null;
    }

    async append(records) {
        if (!records.length) return;
        // createdAt (a Date) only drives the TTL index; the API works on `timestamp` (ISO string).
        await BlzMongodb.mongodbInsertMany(this.connection, this._collection, records.map(r => ({ ...r, createdAt: new Date(r.timestamp) })));
    }

    async get(id) {
        const doc = await BlzMongodb.mongodbFindOne(this.connection, this._collection, { id: { $eq: String(id) } });
        return doc ? clean(doc) : null;
    }

    async summarize(filter) {
        const groupId = {};
        for (const field of filter.groupBy) {
            groupId[field] = field === 'day' ? { $substrBytes: ['$timestamp', 0, 10] }
                : field === 'month' ? { $substrBytes: ['$timestamp', 0, 7] }
                : field === 'hour' ? { $substrBytes: ['$timestamp', 0, 13] }
                : field === 'minute' ? { $substrBytes: ['$timestamp', 0, 16] }
                    : { $ifNull: [`$${field}`, null] };
        }
        const isStatus = (values) => ({ $cond: [{ $in: ['$status', values] }, 1, 0] });
        // Cost in integer nano-USD (exact sums); records written before nano-USD: costMicroUsd × 1000.
        const nanoCost = { $ifNull: ['$costNanoUsd', { $round: [{ $multiply: ['$costMicroUsd', 1000] }, 0] }] };
        const pipeline = [
            { $match: this._match(filter) },
            {
                $group: {
                    _id: groupId,
                    requests: { $sum: 1 },
                    errors: { $sum: isStatus(['error', 'rejected']) },
                    aborted: { $sum: isStatus(['aborted']) },
                    inputTokens: { $sum: '$inputTokens' },
                    outputTokens: { $sum: '$outputTokens' },
                    cacheWriteTokens: { $sum: '$cacheWriteTokens' },
                    cacheReadTokens: { $sum: '$cacheReadTokens' },
                    audioSeconds: { $sum: '$audioSeconds' },
                    audioInputTokens: { $sum: '$audioInputTokens' },
                    audioOutputTokens: { $sum: '$audioOutputTokens' },
                    avgDurationMs: { $avg: '$durationMs' },
                    avgTtftMs: { $avg: '$ttftMs' },
                    firstAt: { $min: '$timestamp' },
                    lastAt: { $max: '$timestamp' },
                    costNanoUsd: { $sum: nanoCost },
                    unpricedRequests: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ok'] }, { $eq: [{ $ifNull: ['$costNanoUsd', { $ifNull: ['$costMicroUsd', null] }] }, null] }] }, 1, 0] } },
                },
            },
            { $sort: { costNanoUsd: -1, requests: -1 } },
            { $limit: UsageSummary.MAX_GROUPS + 1 },
            { $project: { _id: 0, ...Object.fromEntries(filter.groupBy.map(f => [f, `$_id.${f}`])), ...Object.fromEntries([...UsageSummary.METRICS, ...UsageSummary.AVG_METRICS, ...UsageSummary.TIME_METRICS].map(m => [m, 1])) } },
        ];
        const rows = (await BlzMongodb.mongodbAggregate(this.connection, this._collection, pipeline, { allowDiskUse: true }) ?? []).map(row => ({
            ...UsageSummary.withCost({ ...row, costNanoUsd: row.costNanoUsd?.toString?.() ?? row.costNanoUsd }),
            avgDurationMs: Number.isFinite(row.avgDurationMs) ? Math.round(row.avgDurationMs) : null,
            avgTtftMs: Number.isFinite(row.avgTtftMs) ? Math.round(row.avgTtftMs) : null,
        }));
        return UsageSummary.result(UsageSummary.sortRows(rows ?? [], filter.groupBy), filter.groupBy);
    }

    _match(filter) {
        const query = {};
        if (filter.from || filter.to) {
            query.timestamp = {};
            if (filter.from) query.timestamp.$gte = filter.from;
            if (filter.to) query.timestamp.$lt = filter.to;
        }
        for (const field of UsageQuery.FILTER_FIELDS) {
            if (filter[field] !== undefined) query[field] = { $eq: filter[field] };
        }
        if (filter.internal !== undefined) query.internal = filter.internal ? { $eq: true } : { $ne: true };
        if (filter.statusIn) query.status = { $in: filter.statusIn };
        if (filter.sessionIdPrefix) query.sessionId = { $regex: `^${filter.sessionIdPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` };
        return query;
    }

    async query(rawFilter = {}) {
        const filter = UsageQuery.normalize(rawFilter);
        const query = {};
        if (filter.from || filter.to) {
            query.timestamp = {};
            if (filter.from) query.timestamp.$gte = filter.from;
            if (filter.to) query.timestamp.$lt = filter.to;
        }
        for (const field of UsageQuery.FILTER_FIELDS) {
            if (filter[field] !== undefined) query[field] = { $eq: filter[field] };
        }
        if (filter.internal !== undefined) query.internal = filter.internal ? { $eq: true } : { $ne: true };
        if (filter.statusIn) query.status = { $in: filter.statusIn };
        if (filter.sessionIdPrefix) query.sessionId = { $regex: `^${filter.sessionIdPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` };
        if (filter.cursor) {
            query.$or = [
                { timestamp: { $lt: filter.cursor.timestamp } },
                { timestamp: { $eq: filter.cursor.timestamp }, id: { $lt: filter.cursor.id } },
            ];
        }
        const docs = await BlzMongodb.mongodbFind(this.connection, this._collection, query, {
            sort: { timestamp: -1, id: -1 },
            limit: filter.limit + 1,
        });
        const rows = (docs ?? []).map(clean);
        const page = rows.slice(0, filter.limit);
        return { records: page, nextCursor: rows.length > filter.limit ? UsageQuery.encodeCursor(page[page.length - 1]) : null };
    }
};

function clean(doc) {
    const { _id, createdAt, ...record } = doc;
    return record;
}
