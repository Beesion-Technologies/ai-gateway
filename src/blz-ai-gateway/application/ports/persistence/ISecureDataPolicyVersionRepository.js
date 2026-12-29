// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ISecureDataPolicyVersionRepository — published versions of a Secure Data
 * configuration. A version's policy never changes once inserted: only its
 * `status` (published → retired) and its stored self-test result do.
 *
 * Version: { configuration, version, policy, notes, status, publishedAt, publishedBy, selfTest }
 */
module.exports = class ISecureDataPolicyVersionRepository {
    set Connection(_) {}
    /** @returns {Promise<object[]>} Every version of the configuration, any order. */
    async list(configuration)                 { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async get(configuration, version)         { throw new Error('not implemented'); }
    /** @throws 409 SECURE_DATA_VERSION_CONFLICT if (configuration, version) already exists. */
    async insert(record)                      { throw new Error('not implemented'); }
    /** @param {{ status?: string, selfTest?: object }} patch */
    async update(configuration, version, patch) { throw new Error('not implemented'); }
}
