// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const GatewayError = require('../../helper/GatewayError.js');

/**
 * KnowledgeService — long-term knowledge / RAG.
 *
 * Collections are per Tenant: a namespace `knowledge|<tenantId>|<collection>` in the
 * vector store (IVectorStore — Qdrant or memory, its own collection), so a search
 * never crosses Tenants. Callers without a Tenant share the `_global` scope.
 *
 * Ingest: text/markdown documents are split by paragraphs into chunks of up to
 * `chunkChars` (with `chunkOverlap` characters carried over), embedded with the
 * gateway's `embeddingModel` THROUGH the gateway (`embed(texts, metadata, route)`:
 * the caller's own key resolution, quotas, Secure Data, cost and usage record),
 * and stored as `{ docId, title, chunk, text, metadata }`. Re-ingesting a document
 * id replaces its chunks. Search embeds the query the same way.
 *
 * List: the caller's collections (with how many chunks each holds) or the documents of
 * one collection (id, title, chunks, metadata), read from the store without embedding
 * anything — only with a store that supports listing (Qdrant, memory), else 501.
 *
 * Exposed to agents as the in-process MCP server `knowledge` (KnowledgeMcpServer).
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const FOREVER = 100 * 365 * 24 * 3600; // knowledge does not expire (vector stores take a TTL)

const bad = (message) => new GatewayError(400, 'INVALID_KNOWLEDGE_REQUEST', message);

/** Paragraph-based chunking: paragraphs packed up to maxChars; a longer paragraph is cut on sentences/words. */
function chunkText(text, maxChars = 1200, overlap = 150) {
    const paragraphs = String(text).replace(/\r\n/g, '\n').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    const pieces = [];
    for (const p of paragraphs) {
        if (p.length <= maxChars) { pieces.push(p); continue; }
        let rest = p;
        while (rest.length > maxChars) {
            const window = rest.slice(0, maxChars);
            const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('\n'), window.lastIndexOf(' '));
            const at = cut > maxChars * 0.5 ? cut + 1 : maxChars;
            pieces.push(rest.slice(0, at).trim());
            rest = rest.slice(at).trim();
        }
        if (rest) pieces.push(rest);
    }
    const chunks = [];
    let current = '';
    for (const piece of pieces) {
        if (current && current.length + 2 + piece.length > maxChars) {
            chunks.push(current);
            const tail = overlap > 0 ? current.slice(-overlap) : '';
            const start = tail.indexOf(' ');
            current = tail && start >= 0 ? `${tail.slice(start + 1)}\n\n${piece}` : piece;
            if (current.length > maxChars) current = piece;
        } else {
            current = current ? `${current}\n\n${piece}` : piece;
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

module.exports = class KnowledgeService {

    /**
     * @param {object} deps
     * @param {object} deps.vectorStore - IVectorStore with deleteWhere
     * @param {Function} deps.embed     - async (texts[], metadata, route) → number[][]
     * @param {Function} [deps.tenantOf] - async metadata → tenantId|null
     */
    constructor({ vectorStore, embed, tenantOf = async () => null, chunkChars = 1200, chunkOverlap = 150, maxResults = 10, minScore = 0.2, maxDocumentChars = 1_000_000, embedBatch = 64, maxListChunks = 20000 } = {}) {
        this._store = vectorStore;
        this._embed = embed;
        this._tenantOf = tenantOf;
        this._chunkChars = chunkChars;
        this._chunkOverlap = chunkOverlap;
        this._maxResults = maxResults;
        this._minScore = minScore;
        this._maxDocumentChars = maxDocumentChars;
        this._embedBatch = embedBatch;
        this._maxListChunks = maxListChunks;
    }

    static chunkText(text, maxChars, overlap) { return chunkText(text, maxChars, overlap); }

    async _prefix(metadata) {
        const tenantId = (await this._tenantOf(metadata)) ?? '_global';
        return `knowledge|${tenantId}|`;
    }

    async _namespace(collection, metadata) {
        if (!NAME.test(collection ?? '')) throw bad('collection: letters, digits, "_", "-", "." (up to 64)');
        return `${await this._prefix(metadata)}${collection}`;
    }

    /** @returns {Promise<{ collection, documents: { id, chunks }[] }>} */
    async ingest({ collection, documents } = {}, metadata = {}) {
        const ns = await this._namespace(collection, metadata);
        if (!Array.isArray(documents) || !documents.length || documents.length > 100) throw bad('documents: 1 to 100 { id?, title?, text, metadata? }');
        const out = [];
        for (const doc of documents) {
            if (!doc || typeof doc.text !== 'string' || !doc.text.trim()) throw bad('each document needs a non-empty text');
            if (doc.text.length > this._maxDocumentChars) throw bad(`a document is longer than ${this._maxDocumentChars} characters`);
            const docId = doc.id ? String(doc.id).slice(0, 200) : crypto.createHash('sha256').update(doc.text).digest('hex').slice(0, 24);
            const chunks = chunkText(doc.text, this._chunkChars, this._chunkOverlap);
            const vectors = [];
            for (let i = 0; i < chunks.length; i += this._embedBatch) {
                vectors.push(...await this._embed(chunks.slice(i, i + this._embedBatch), metadata, 'knowledge.ingest'));
            }
            await this._store.deleteWhere(ns, 'docId', docId); // re-ingest replaces the document
            for (let i = 0; i < chunks.length; i++) {
                await this._store.upsert(ns, `${docId}#${i}`, vectors[i], {
                    docId, title: doc.title ? String(doc.title).slice(0, 300) : null, chunk: i, text: chunks[i],
                    metadata: doc.metadata && typeof doc.metadata === 'object' ? doc.metadata : null,
                }, FOREVER);
            }
            out.push({ id: docId, chunks: chunks.length });
        }
        return { collection, documents: out };
    }

    /** @returns {Promise<{ collection, results: { docId, title, chunk, score, text, metadata }[] }>} */
    async search({ collection, query, k } = {}, metadata = {}) {
        const ns = await this._namespace(collection, metadata);
        if (typeof query !== 'string' || !query.trim()) throw bad('query is required');
        const limit = Math.min(Math.max(Number(k) || 5, 1), this._maxResults);
        const [vector] = await this._embed([query], metadata, 'knowledge.search');
        const hits = await this._store.search(ns, vector, { limit, minScore: this._minScore });
        return {
            collection,
            results: hits.map(h => ({ docId: h.payload?.docId ?? null, title: h.payload?.title ?? null, chunk: h.payload?.chunk ?? null,
                score: Number(h.score.toFixed(4)), text: h.payload?.text ?? '', metadata: h.payload?.metadata ?? null })),
        };
    }

    /**
     * Without collection: `{ collections: { name, chunks }[] }` of the caller's Tenant, by name.
     * With collection: `{ collection, documents: { id, title, chunks, metadata }[], chunks, truncated }`, by id.
     */
    async list({ collection } = {}, metadata = {}) {
        const unsupported = () => new GatewayError(501, 'KNOWLEDGE_LISTING_UNSUPPORTED', 'this knowledge store cannot list collections or documents');
        if (collection === undefined || collection === null || collection === '') {
            const prefix = await this._prefix(metadata);
            const spaces = await this._store.namespaces(prefix);
            if (!spaces) throw unsupported();
            return {
                collections: spaces.map(s => ({ name: s.namespace.slice(prefix.length), chunks: s.count }))
                    .filter(c => NAME.test(c.name))
                    .sort((a, b) => a.name.localeCompare(b.name)),
            };
        }
        const ns = await this._namespace(collection, metadata);
        const found = await this._store.entries(ns, { limit: this._maxListChunks, fields: ['docId', 'title', 'chunk', 'metadata'] });
        if (!found) throw unsupported();
        const docs = new Map();
        for (const p of found.payloads) {
            if (!p?.docId) continue;
            const d = docs.get(p.docId) ?? { id: p.docId, title: null, chunks: 0, metadata: null };
            d.chunks++;
            if (p.chunk === 0 || d.title === null) { d.title = p.title ?? d.title; d.metadata = p.metadata ?? d.metadata; }
            docs.set(p.docId, d);
        }
        return {
            collection,
            documents: [...docs.values()].sort((a, b) => a.id.localeCompare(b.id)),
            chunks: found.payloads.length,
            truncated: found.truncated,
        };
    }

    async remove({ collection, documentId } = {}, metadata = {}) {
        const ns = await this._namespace(collection, metadata);
        if (documentId) await this._store.deleteWhere(ns, 'docId', String(documentId));
        else await this._store.deleteWhere(ns);
        return { collection, documentId: documentId ?? null, deleted: true };
    }
};
