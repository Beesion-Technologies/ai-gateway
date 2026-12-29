// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const IVectorStore = require('../../../../application/ports/persistence/IVectorStore.js');
const log = require('../../../../application/helper/Log.js').get('QdrantVectorStore');

/**
 * QdrantVectorStore — semantic cache entries in Qdrant (Apache 2.0), over its REST
 * API (axios, already a dependency — no Qdrant client needed).
 *
 *   persistence.usecases.semanticCache: { adapter: qdrant, collection: GatewaySemanticCache }
 *   persistence.connections.qdrant: $BEE_AI_QDRANT_CONNECTION   # {"url":"http://qdrant:6333","apiKey":"…"}
 *
 * One collection (cosine, created on the first write with the embedding's size,
 * plus keyword/integer payload indexes on `ns` and `expiresAt`); every point
 * carries its namespace and expiry, and every search filters by both. Expired
 * points are deleted at most every `purgeEveryMs` (on writes).
 */
const NAME = /^[A-Za-z0-9_-]{1,255}$/;

module.exports = class QdrantVectorStore extends IVectorStore {

    constructor({ url, apiKey, timeoutMs = 2000 } = {}, collection, { http, now = Date.now, purgeEveryMs = 10 * 60 * 1000 } = {}) {
        super();
        if (!url) throw new Error('[QdrantVectorStore] persistence.connections.qdrant.url is required');
        if (!NAME.test(collection ?? '')) throw new Error(`[QdrantVectorStore] invalid collection "${collection}"`);
        this._base = `${url.replace(/\/+$/, '')}/collections/${collection}`;
        this._headers = apiKey ? { 'api-key': apiKey } : {};
        this._timeoutMs = timeoutMs;
        this._http = http ?? require('axios');
        this._now = now;
        this._purgeEveryMs = purgeEveryMs;
        this._lastPurge = -Infinity; // the first write also purges what earlier runs left expired
        this._ready = null; // collection known to exist
    }

    async _request(method, path, data) {
        return this._http.request({ method, url: `${this._base}${path}`, data, headers: this._headers, timeout: this._timeoutMs });
    }

    _filter(namespace) {
        const nowSec = Math.floor(this._now() / 1000);
        return { must: [{ key: 'ns', match: { value: namespace } }, { key: 'expiresAt', range: { gt: nowSec } }] };
    }

    async search(namespace, vector, { limit = 1, minScore = 0 } = {}) {
        try {
            const { data } = await this._request('post', '/points/search', {
                vector, limit, score_threshold: minScore, with_payload: true, filter: this._filter(namespace),
            });
            return (data?.result ?? []).map(p => ({ id: String(p.id), score: p.score, payload: p.payload?.value ?? null }));
        } catch (err) {
            if (err.response?.status === 404) return []; // collection not created yet: nothing cached
            throw err;
        }
    }

    async _ensureCollection(size) {
        if (this._ready) return this._ready;
        this._ready = (async () => {
            try {
                await this._request('get', '');
            } catch (err) {
                if (err.response?.status !== 404) throw err;
                await this._request('put', '', { vectors: { size, distance: 'Cosine' } }).catch((e) => {
                    if (e.response?.status !== 409) throw e; // created meanwhile by another replica
                });
                await this._request('put', '/index', { field_name: 'ns', field_schema: 'keyword' });
                await this._request('put', '/index', { field_name: 'expiresAt', field_schema: 'integer' });
            }
        })().catch((err) => { this._ready = null; throw err; });
        return this._ready;
    }

    async deleteWhere(namespace, field = null, value = null) {
        const must = [{ key: 'ns', match: { value: namespace } }];
        if (field) must.push({ key: `value.${field}`, match: { value } });
        try {
            await this._request('post', '/points/delete?wait=true', { filter: { must } });
        } catch (err) {
            if (err.response?.status !== 404) throw err; // no collection yet: nothing to delete
        }
    }

    /** Namespaces by prefix: Qdrant's facet over the indexed `ns` (counts of live points), filtered here. */
    async namespaces(prefix, { limit = 10000 } = {}) {
        const nowSec = Math.floor(this._now() / 1000);
        try {
            const { data } = await this._request('post', '/facet', {
                key: 'ns', limit, exact: true, filter: { must: [{ key: 'expiresAt', range: { gt: nowSec } }] },
            });
            return (data?.result?.hits ?? [])
                .filter(h => typeof h.value === 'string' && h.value.startsWith(prefix))
                .map(h => ({ namespace: h.value, count: h.count }));
        } catch (err) {
            if (err.response?.status === 404) return []; // collection not created yet
            throw err;
        }
    }

    /** Payloads of a namespace (no vectors; only `fields` of each payload when given), scrolled in pages up to `limit`. */
    async entries(namespace, { limit = 10000, fields = null, pageSize = 256 } = {}) {
        const payloads = [];
        let offset = null;
        try {
            do {
                const { data } = await this._request('post', '/points/scroll', {
                    filter: this._filter(namespace), with_payload: fields ? fields.map(f => `value.${f}`) : true, with_vector: false,
                    limit: Math.min(pageSize, limit - payloads.length + 1), ...(offset !== null ? { offset } : {}),
                });
                for (const p of data?.result?.points ?? []) payloads.push(p.payload?.value ?? null);
                offset = data?.result?.next_page_offset ?? null;
            } while (offset !== null && payloads.length <= limit);
        } catch (err) {
            if (err.response?.status !== 404) throw err;
        }
        const truncated = payloads.length > limit || offset !== null;
        return { payloads: payloads.slice(0, limit), truncated };
    }

    async upsert(namespace, id, vector, payload, ttlSeconds) {
        await this._ensureCollection(vector.length);
        const expiresAt = Math.floor(this._now() / 1000) + Math.ceil(ttlSeconds);
        // Qdrant ids are UUIDs or integers: derive a stable UUID from the caller's id.
        const pointId = toUuid(`${namespace}:${id}`);
        await this._request('put', '/points?wait=false', { points: [{ id: pointId, vector, payload: { ns: namespace, expiresAt, value: payload } }] });
        if (this._now() - this._lastPurge > this._purgeEveryMs) {
            this._lastPurge = this._now();
            this._request('post', '/points/delete?wait=false', { filter: { must: [{ key: 'expiresAt', range: { lte: Math.floor(this._now() / 1000) } }] } })
                .catch(err => log.warn(`purge of expired entries failed: ${err.message}`));
        }
    }
};

function toUuid(text) {
    const h = crypto.createHash('sha256').update(text).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
