// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ISecureDataPolicyRepository — the gateway's default Secure Data assignment:
 * the configuration version applied to calls without a Tenant (or whose
 * Tenant has none assigned). Set through the API; config is the fallback.
 *
 * Record: { configuration, version, enabled, updatedAt, updatedBy }
 *
 * getLegacy() returns the single policy stored before configurations and
 * versions existed ({ policy, version: number, updatedAt, updatedBy }), read
 * once by the migration.
 */
module.exports = class ISecureDataPolicyRepository {
    set Connection(_) {}
    /** @returns {Promise<{ configuration: string, version: string, enabled: boolean, updatedAt: string, updatedBy: string|null }|null>} */
    async get()          { throw new Error('not implemented'); }
    async save(record)   { throw new Error('not implemented'); }
    async remove()       { throw new Error('not implemented'); }
    /** @returns {Promise<{ policy: object, version: number, updatedAt: string, updatedBy: string|null }|null>} */
    async getLegacy()    { return null; }
}
