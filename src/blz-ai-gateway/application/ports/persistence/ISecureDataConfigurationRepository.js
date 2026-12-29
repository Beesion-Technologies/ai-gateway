// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ISecureDataConfigurationRepository — Secure Data configurations (a name that
 * groups policy versions, see SecureDataConfigurationService) and the single
 * editable draft each one may have.
 *
 * Configuration: { name, description, createdAt, createdBy }
 * Draft:         { configuration, policy, baseVersion, updatedAt, updatedBy }
 */
module.exports = class ISecureDataConfigurationRepository {
    set Connection(_) {}
    /** @returns {Promise<object[]>} */
    async list()                 { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async get(name)              { throw new Error('not implemented'); }
    async save(configuration)    { throw new Error('not implemented'); }
    async remove(name)           { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async getDraft(name)         { throw new Error('not implemented'); }
    async saveDraft(draft)       { throw new Error('not implemented'); }
    async removeDraft(name)      { throw new Error('not implemented'); }
}
