// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IVectorStore — nearest-neighbour search for the semantic response cache.
 * Entries live in a `namespace` (an opaque, already-hashed scope: tenant, model,
 * conversation context…) and expire after their TTL; a search never crosses
 * namespaces and never returns an expired entry. Similarity is cosine, in [-1, 1].
 */
module.exports = class IVectorStore {
    /** @returns {Promise<{ id: string, score: number, payload: object }[]>} best first, score ≥ minScore */
    async search(namespace, vector, { limit = 1, minScore = 0 } = {}) { throw new Error('not implemented'); }

    /** @returns {Promise<void>} */
    async upsert(namespace, id, vector, payload, ttlSeconds) { throw new Error('not implemented'); }

    /**
     * Deletes the entries of a namespace whose payload[field] === value (knowledge: every
     * chunk of a document), or the whole namespace without a field. Used by the knowledge
     * store; the semantic cache only expires entries.
     * @returns {Promise<void>}
     */
    async deleteWhere(namespace, field = null, value = null) { throw new Error('not implemented'); }

    /**
     * Optional (knowledge listing). The namespaces that start with `prefix`, with how many
     * live entries each holds. A store without listing leaves it as is: callers get null.
     * @returns {Promise<{ namespace: string, count: number }[] | null>}
     */
    async namespaces(prefix) { return null; }

    /**
     * Optional (knowledge listing). The payload of every live entry of a namespace, without
     * vectors (only the top-level `fields` of each payload when given), up to `limit` entries;
     * `truncated` tells there were more.
     * @returns {Promise<{ payloads: object[], truncated: boolean } | null>}
     */
    async entries(namespace, { limit = 10000, fields = null } = {}) { return null; }

    async close() {}
};
