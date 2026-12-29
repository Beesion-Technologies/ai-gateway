// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Batch stores (decision D15: no new dependencies) — files, batches and one
 * item per request line, with a lease-based work queue on the same store, so several
 * replicas can share the work:
 *
 *   files   insertFile(file, lines) · getFile(id) · listFiles({ owner, purpose, limit })
 *           deleteFile(id) · readLines(fileId) → string[]
 *   batches insertBatch(batch, items) · getBatch(id) · listBatches({ owner, limit })
 *           listBatchesByStatus(statuses, limit) · updateBatch(id, patch, { ifStatus }) → boolean
 *   items   claimItems(batchIds, { now, leaseMs, workerId, limit }) → items
 *           finishItem(id, workerId, { status, result }) → boolean
 *           releaseItem(id, workerId, notBefore) → boolean (back to pending: retry later)
 *           countItems(batchId) → { pending, running, completed, failed, expired, cancelled }
 *           markItems(batchId, fromStatuses, toStatus) · listItems(batchId) · deleteItems(batchId)
 *           acquireFinalizer(batchId, workerId, { now, leaseMs }) → boolean (one replica writes the output)
 *
 * An item is claimable when `pending` and `notBefore <= now`, or `running` with an
 * expired lease (its worker died). A claim only succeeds if the item is still in the
 * state it was read in (optimistic, one conditional update per item).
 */
const ITEM_STATUSES = ['pending', 'running', 'completed', 'failed', 'expired', 'cancelled'];
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const claimable = (it, now) => (it.status === 'pending' && (it.notBefore ?? 0) <= now) || (it.status === 'running' && (it.leaseUntil ?? 0) < now);

class MemoryBatchRepository {
    constructor() {
        this._files = new Map();
        this._lines = new Map();   // fileId → string[]
        this._batches = new Map();
        this._items = new Map();   // itemId → item
    }

    async insertFile(file, lines) { this._files.set(file.id, clone(file)); this._lines.set(file.id, [...lines]); }
    async getFile(id) { return clone(this._files.get(id)) ?? null; }
    async listFiles({ owner, purpose, limit = 100 } = {}) {
        return [...this._files.values()].filter(f => (!owner || f.owner === owner) && (!purpose || f.purpose === purpose))
            .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(clone);
    }
    async deleteFile(id) { const had = this._files.delete(id); this._lines.delete(id); return had; }
    async readLines(fileId) { return [...(this._lines.get(fileId) ?? [])]; }

    async insertBatch(batch, items) {
        this._batches.set(batch.id, clone(batch));
        for (const it of items) this._items.set(it.id, clone(it));
    }
    async getBatch(id) { return clone(this._batches.get(id)) ?? null; }
    async listBatches({ owner, limit = 100 } = {}) {
        return [...this._batches.values()].filter(b => !owner || b.owner === owner)
            .sort((a, b) => b.created_at - a.created_at).slice(0, limit).map(clone);
    }
    async listBatchesByStatus(statuses, limit = 100) {
        return [...this._batches.values()].filter(b => statuses.includes(b.status)).slice(0, limit).map(clone);
    }
    async updateBatch(id, patch, { ifStatus } = {}) {
        const b = this._batches.get(id);
        if (!b || (ifStatus && !(Array.isArray(ifStatus) ? ifStatus : [ifStatus]).includes(b.status))) return false;
        Object.assign(b, clone(patch));
        return true;
    }

    async claimItems(batchIds, { now, leaseMs, workerId, limit }) {
        const out = [];
        for (const it of this._items.values()) {
            if (out.length >= limit) break;
            if (!batchIds.includes(it.batchId) || !claimable(it, now)) continue;
            Object.assign(it, { status: 'running', leaseUntil: now + leaseMs, workerId, attempts: (it.attempts ?? 0) + 1 });
            out.push(clone(it));
        }
        return out;
    }
    async finishItem(id, workerId, { status, result }) {
        const it = this._items.get(id);
        if (!it || it.status !== 'running' || it.workerId !== workerId) return false;
        Object.assign(it, { status, result: clone(result), leaseUntil: 0 });
        return true;
    }
    async releaseItem(id, workerId, notBefore) {
        const it = this._items.get(id);
        if (!it || it.status !== 'running' || it.workerId !== workerId) return false;
        Object.assign(it, { status: 'pending', notBefore, leaseUntil: 0, workerId: null });
        return true;
    }
    async countItems(batchId) {
        const counts = Object.fromEntries(ITEM_STATUSES.map(s => [s, 0]));
        for (const it of this._items.values()) if (it.batchId === batchId) counts[it.status]++;
        return counts;
    }
    async markItems(batchId, fromStatuses, toStatus) {
        let n = 0;
        for (const it of this._items.values()) if (it.batchId === batchId && fromStatuses.includes(it.status)) { it.status = toStatus; n++; }
        return n;
    }
    async listItems(batchId) {
        return [...this._items.values()].filter(it => it.batchId === batchId).sort((a, b) => a.index - b.index).map(clone);
    }
    async acquireFinalizer(batchId, workerId, { now, leaseMs }) {
        const b = this._batches.get(batchId);
        if (!b || b.status !== 'finalizing' || (b.finalizer && (b.finalizerUntil ?? 0) >= now && b.finalizer !== workerId)) return false;
        Object.assign(b, { finalizer: workerId, finalizerUntil: now + leaseMs });
        return true;
    }
    async deleteItems(batchId) {
        for (const [id, it] of this._items) if (it.batchId === batchId) this._items.delete(id);
    }
}

/**
 * MongoDB: collections `{collection}Files`, `{collection}FileLines` (one document per
 * line), `{collection}Batches`, `{collection}Items` (one document per request).
 */
class MongoDbBatchRepository {
    constructor(connection, collection, { mongo } = {}) {
        if (!collection) throw new Error('[MongoDbBatchRepository] collection is required');
        this._connection = connection;
        this._c = { files: `${collection}Files`, lines: `${collection}FileLines`, batches: `${collection}Batches`, items: `${collection}Items` };
        this._mongo = mongo ?? require('@blazedpath/commons').BlzMongodb;
    }

    async init() {
        const idx = (c, keys) => this._mongo.mongodbCreateIndex(this._connection, c, keys).catch(() => {});
        await Promise.all([
            idx(this._c.files, { id: 1 }), idx(this._c.lines, { fileId: 1, index: 1 }),
            idx(this._c.batches, { id: 1 }), idx(this._c.batches, { status: 1 }),
            idx(this._c.items, { batchId: 1, status: 1, notBefore: 1 }), idx(this._c.items, { id: 1 }),
        ]);
    }

    _strip(doc) { if (!doc) return null; const { _id, ...rest } = doc; return rest; }

    async insertFile(file, lines) {
        // Lines first: a file is only visible once all its lines are stored.
        for (let i = 0; i < lines.length; i += 1000) {
            await this._mongo.mongodbInsertMany(this._connection, this._c.lines, lines.slice(i, i + 1000).map((line, k) => ({ fileId: file.id, index: i + k, line })));
        }
        await this._mongo.mongodbInsertOne(this._connection, this._c.files, { ...file });
    }
    async getFile(id) { return this._strip(await this._mongo.mongodbFindOne(this._connection, this._c.files, { id: { $eq: id } })); }
    async listFiles({ owner, purpose, limit = 100 } = {}) {
        const q = {};
        if (owner) q.owner = { $eq: owner };
        if (purpose) q.purpose = { $eq: purpose };
        return (await this._mongo.mongodbFind(this._connection, this._c.files, q, { sort: { createdAt: -1 }, limit })).map(d => this._strip(d));
    }
    async deleteFile(id) {
        const n = await this._mongo.mongodbDeleteMany(this._connection, this._c.files, { id: { $eq: id } });
        await this._mongo.mongodbDeleteMany(this._connection, this._c.lines, { fileId: { $eq: id } });
        return n > 0;
    }
    async readLines(fileId) {
        const rows = await this._mongo.mongodbFind(this._connection, this._c.lines, { fileId: { $eq: fileId } }, { sort: { index: 1 }, projection: { line: 1 } });
        return rows.map(r => r.line);
    }

    async insertBatch(batch, items) {
        for (let i = 0; i < items.length; i += 1000) await this._mongo.mongodbInsertMany(this._connection, this._c.items, items.slice(i, i + 1000).map(it => ({ ...it })));
        await this._mongo.mongodbInsertOne(this._connection, this._c.batches, { ...batch });
    }
    async getBatch(id) { return this._strip(await this._mongo.mongodbFindOne(this._connection, this._c.batches, { id: { $eq: id } })); }
    async listBatches({ owner, limit = 100 } = {}) {
        const q = owner ? { owner: { $eq: owner } } : {};
        return (await this._mongo.mongodbFind(this._connection, this._c.batches, q, { sort: { created_at: -1 }, limit })).map(d => this._strip(d));
    }
    async listBatchesByStatus(statuses, limit = 100) {
        return (await this._mongo.mongodbFind(this._connection, this._c.batches, { status: { $in: statuses } }, { limit })).map(d => this._strip(d));
    }
    async updateBatch(id, patch, { ifStatus } = {}) {
        const q = { id: { $eq: id } };
        if (ifStatus) q.status = { $in: Array.isArray(ifStatus) ? ifStatus : [ifStatus] };
        const r = await this._mongo.mongodbUpdateOne(this._connection, this._c.batches, q, { $set: patch });
        return (r?.matchedCount ?? r?.modifiedCount ?? 0) > 0;
    }

    async claimItems(batchIds, { now, leaseMs, workerId, limit }) {
        if (!batchIds.length) return [];
        const candidates = await this._mongo.mongodbFind(this._connection, this._c.items, {
            batchId: { $in: batchIds },
            $or: [{ status: 'pending', notBefore: { $lte: now } }, { status: 'running', leaseUntil: { $lt: now } }],
        }, { sort: { index: 1 }, limit: limit * 2 });
        const out = [];
        for (const it of candidates) {
            if (out.length >= limit) break;
            // Conditional on the state it was read in: another replica may have taken it meanwhile.
            const r = await this._mongo.mongodbUpdateOne(this._connection, this._c.items,
                { id: { $eq: it.id }, status: { $eq: it.status }, leaseUntil: { $eq: it.leaseUntil ?? 0 }, attempts: { $eq: it.attempts ?? 0 } },
                { $set: { status: 'running', leaseUntil: now + leaseMs, workerId }, $inc: { attempts: 1 } });
            if (r?.modifiedCount === 1) out.push({ ...this._strip(it), status: 'running', leaseUntil: now + leaseMs, workerId, attempts: (it.attempts ?? 0) + 1 });
        }
        return out;
    }
    async finishItem(id, workerId, { status, result }) {
        const r = await this._mongo.mongodbUpdateOne(this._connection, this._c.items,
            { id: { $eq: id }, status: { $eq: 'running' }, workerId: { $eq: workerId } },
            { $set: { status, result, leaseUntil: 0 } });
        return r?.modifiedCount === 1;
    }
    async releaseItem(id, workerId, notBefore) {
        const r = await this._mongo.mongodbUpdateOne(this._connection, this._c.items,
            { id: { $eq: id }, status: { $eq: 'running' }, workerId: { $eq: workerId } },
            { $set: { status: 'pending', notBefore, leaseUntil: 0, workerId: null } });
        return r?.modifiedCount === 1;
    }
    async countItems(batchId) {
        const rows = await this._mongo.mongodbAggregate(this._connection, this._c.items, [
            { $match: { batchId: { $eq: batchId } } }, { $group: { _id: '$status', n: { $sum: 1 } } },
        ]);
        const counts = Object.fromEntries(ITEM_STATUSES.map(s => [s, 0]));
        for (const r of rows) counts[r._id] = r.n;
        return counts;
    }
    async markItems(batchId, fromStatuses, toStatus) {
        const r = await this._mongo.mongodbUpdateMany(this._connection, this._c.items,
            { batchId: { $eq: batchId }, status: { $in: fromStatuses } }, { $set: { status: toStatus } });
        return r?.modifiedCount ?? 0;
    }
    async listItems(batchId) {
        return (await this._mongo.mongodbFind(this._connection, this._c.items, { batchId: { $eq: batchId } }, { sort: { index: 1 } })).map(d => this._strip(d));
    }
    async acquireFinalizer(batchId, workerId, { now, leaseMs }) {
        const r = await this._mongo.mongodbUpdateOne(this._connection, this._c.batches,
            { id: { $eq: batchId }, status: { $eq: 'finalizing' }, $or: [{ finalizer: { $eq: null } }, { finalizerUntil: { $lt: now } }, { finalizer: { $eq: workerId } }] },
            { $set: { finalizer: workerId, finalizerUntil: now + leaseMs } });
        return (r?.matchedCount ?? 0) > 0;
    }
    async deleteItems(batchId) {
        await this._mongo.mongodbDeleteMany(this._connection, this._c.items, { batchId: { $eq: batchId } });
    }
}

module.exports = { MemoryBatchRepository, MongoDbBatchRepository };
