// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Feedback stores: append, query, and summarize by the attributes copied from the
 * usage record (model, prompt, experiment variant, tenant…). Port contract:
 *   append(record) · query({ usageId?, correlationId?, username?, limit? }) · summarize({ groupBy, username?, tenantId?, from?, to? })
 */
const GROUP_FIELDS = ['model', 'adapterId', 'promptName', 'promptVersion', 'experiment', 'variant', 'tenantId', 'route', 'day'];

function summarizeRecords(records, groupBy) {
    const groups = new Map();
    for (const r of records) {
        const keys = groupBy.map(f => (f === 'day' ? String(r.createdAt).slice(0, 10) : r[f] ?? null));
        const k = JSON.stringify(keys);
        let g = groups.get(k);
        if (!g) {
            g = { ...Object.fromEntries(groupBy.map((f, i) => [f, keys[i]])), count: 0, sum: 0, positive: 0, negative: 0 };
            groups.set(k, g);
        }
        g.count++;
        g.sum += r.score;
        if (r.score > 0) g.positive++;
        if (r.score < 0) g.negative++;
    }
    return [...groups.values()]
        .map(({ sum, ...g }) => ({ ...g, avgScore: g.count ? Number((sum / g.count).toFixed(4)) : null }))
        .sort((a, b) => b.count - a.count);
}

const inRange = (r, f) => (!f.from || r.createdAt >= f.from) && (!f.to || r.createdAt <= f.to);

class MemoryFeedbackRepository {
    constructor({ max = 100000 } = {}) {
        this._records = [];
        this._max = max;
    }

    async append(record) {
        this._records.push({ ...record });
        if (this._records.length > this._max) this._records.shift();
    }

    async query(f = {}) {
        const limit = Math.min(Number(f.limit) || 100, 1000);
        return this._records
            .filter(r => (!f.usageId || r.usageId === f.usageId) && (!f.correlationId || r.correlationId === f.correlationId)
                && (!f.username || r.username === f.username) && (!f.tenantId || r.tenantId === f.tenantId) && inRange(r, f))
            .slice(-limit)
            .reverse();
    }

    async summarize(f) {
        const rows = this._records.filter(r => (!f.username || r.username === f.username) && (!f.tenantId || r.tenantId === f.tenantId) && inRange(r, f));
        return summarizeRecords(rows, f.groupBy);
    }
}

/** MongoDB: one document per feedback in `collection`. */
class MongoDbFeedbackRepository {
    constructor(connection, collection, { mongo } = {}) {
        if (!collection) throw new Error('[MongoDbFeedbackRepository] collection is required');
        this._connection = connection;
        this._collection = collection;
        this._mongo = mongo ?? require('@blazedpath/commons').BlzMongodb;
    }

    _match(f) {
        const q = {};
        for (const k of ['usageId', 'correlationId', 'username', 'tenantId']) if (f[k]) q[k] = { $eq: f[k] };
        if (f.from || f.to) q.createdAt = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };
        return q;
    }

    async append(record) {
        await this._mongo.mongodbInsertOne(this._connection, this._collection, { ...record });
    }

    async query(f = {}) {
        const rows = await this._mongo.mongodbFind(this._connection, this._collection, this._match(f),
            { sort: { createdAt: -1 }, limit: Math.min(Number(f.limit) || 100, 1000) });
        return rows.map(({ _id, ...r }) => r);
    }

    async summarize(f) {
        const id = Object.fromEntries(f.groupBy.map(g => [g, g === 'day' ? { $substrBytes: ['$createdAt', 0, 10] } : { $ifNull: [`$${g}`, null] }]));
        const rows = await this._mongo.mongodbAggregate(this._connection, this._collection, [
            { $match: this._match(f) },
            {
                $group: {
                    _id: id,
                    count: { $sum: 1 },
                    avgScore: { $avg: '$score' },
                    positive: { $sum: { $cond: [{ $gt: ['$score', 0] }, 1, 0] } },
                    negative: { $sum: { $cond: [{ $lt: ['$score', 0] }, 1, 0] } },
                },
            },
            { $sort: { count: -1 } },
            { $limit: 1000 },
        ]);
        return rows.map(r => ({
            ...Object.fromEntries(f.groupBy.map(g => [g, r._id?.[g] ?? null])),
            count: r.count, positive: r.positive, negative: r.negative,
            avgScore: r.avgScore === null ? null : Number(r.avgScore.toFixed(4)),
        }));
    }
}

module.exports = { MemoryFeedbackRepository, MongoDbFeedbackRepository, GROUP_FIELDS, summarizeRecords };
