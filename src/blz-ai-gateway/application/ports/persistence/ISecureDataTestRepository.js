// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ISecureDataTestRepository — Secure Data test cases, stored apart from the
 * versions: each belongs to one configuration and applies to the versions
 * matching its `versions` range.
 *
 * Test: { id, configuration, versions, name, language, text | messages, llmResponse, expect, updatedAt, updatedBy }
 */
module.exports = class ISecureDataTestRepository {
    set Connection(_) {}
    /** @returns {Promise<object[]>} */
    async list(configuration)       { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async get(configuration, id)    { throw new Error('not implemented'); }
    async save(test)                { throw new Error('not implemented'); }
    async remove(configuration, id) { throw new Error('not implemented'); }
}
