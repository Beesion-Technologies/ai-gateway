// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ILlmModelRepository — LLM models added at runtime through the API, on top of
 * the ones each adapter declares in its card (see LlmModelService).
 *
 * A model record: { id, adapterId, name?, description?, default?, updatedAt, updatedBy }.
 * `id` is unique across every LLM.
 */
module.exports = class ILlmModelRepository {
    set Connection(_) {}
    async list()           { throw new Error('not implemented'); } // → record[]
    async get(id)          { throw new Error('not implemented'); } // → record | null
    async insert(record)   { throw new Error('not implemented'); } // → false if `id` already exists (atomic)
    async update(record)   { throw new Error('not implemented'); }
    async delete(id)       { throw new Error('not implemented'); }
}
