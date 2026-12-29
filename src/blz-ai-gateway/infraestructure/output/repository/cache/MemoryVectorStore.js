// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IVectorStore = require('../../../../application/ports/persistence/IVectorStore.js');

/** MemoryVectorStore — brute-force cosine search in-process (tests, single replica), bounded per namespace. */
module.exports = class MemoryVectorStore extends IVectorStore {

    constructor({ maxPerNamespace = 1000, now = Date.now } = {}) {
        super();
        this._max = maxPerNamespace;
        this._now = now;
        this._spaces = new Map(); // namespace → Map(id → { vector, norm, payload, expires })
    }

    async search(namespace, vector, { limit = 1, minScore = 0 } = {}) {
        const space = this._spaces.get(namespace);
        if (!space) return [];
        const now = this._now();
        const norm = Math.hypot(...vector);
        const hits = [];
        for (const [id, e] of space) {
            if (e.expires <= now) { space.delete(id); continue; }
            if (e.vector.length !== vector.length || !norm || !e.norm) continue;
            let dot = 0;
            for (let i = 0; i < vector.length; i++) dot += vector[i] * e.vector[i];
            const score = dot / (norm * e.norm);
            if (score >= minScore) hits.push({ id, score, payload: e.payload });
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, limit);
    }

    async deleteWhere(namespace, field = null, value = null) {
        const space = this._spaces.get(namespace);
        if (!space) return;
        if (!field) { this._spaces.delete(namespace); return; }
        for (const [id, e] of space) if (e.payload?.[field] === value) space.delete(id);
    }

    async namespaces(prefix) {
        const now = this._now();
        const out = [];
        for (const [namespace, space] of this._spaces) {
            if (!namespace.startsWith(prefix)) continue;
            let count = 0;
            for (const e of space.values()) if (e.expires > now) count++;
            if (count) out.push({ namespace, count });
        }
        return out;
    }

    async entries(namespace, { limit = 10000, fields = null } = {}) {
        const space = this._spaces.get(namespace);
        if (!space) return { payloads: [], truncated: false };
        const now = this._now();
        const live = [...space.values()].filter(e => e.expires > now);
        const pick = (p) => (fields && p && typeof p === 'object' ? Object.fromEntries(fields.filter(f => f in p).map(f => [f, p[f]])) : p);
        return { payloads: live.slice(0, limit).map(e => pick(e.payload)), truncated: live.length > limit };
    }

    async upsert(namespace, id, vector, payload, ttlSeconds) {
        let space = this._spaces.get(namespace);
        if (!space) this._spaces.set(namespace, space = new Map());
        space.delete(id);
        space.set(id, { vector: [...vector], norm: Math.hypot(...vector), payload, expires: this._now() + ttlSeconds * 1000 });
        while (space.size > this._max) space.delete(space.keys().next().value);
    }
};
