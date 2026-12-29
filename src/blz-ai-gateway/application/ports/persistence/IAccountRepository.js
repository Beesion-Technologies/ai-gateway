// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * IAccountRepository — persistence port for Account entities.
 *
 * An Account belongs to exactly one Tenant (`tenantId`). Users are associated
 * to an Account via `users` (a list of `{ username, apikeyHash, apikeyEncrypted }`) — at
 * consumption time, the Account a user belongs to determines its Tenant, whose
 * LLM API keys the call uses (see TenantAwareApiKeyRepository). Accounts hold
 * no LLM keys of their own.
 *
 * `apikeyHash` is optional — most users never need one, since JWT auth
 * already identifies them everywhere. It's only needed to authenticate the
 * user on the handful of endpoints that don't propagate a JWT identity (see
 * AuthenticationAccountApiKeyAdapter) — a one-way hash when present, never the
 * plaintext key, `null` when unset. `apikeyEncrypted` is the same key
 * encrypted (ApiKeyCipher), so its user can read it back; `null` when unset
 * or stored before keys were encrypted. Hashing/encrypting is the caller's
 * responsibility, this port only ever stores/compares them.
 */
module.exports = class IAccountRepository {
    set Connection(_) {}
    async create(tenantId, name)                         { throw new Error('not implemented'); }
    async get(id)                                        { throw new Error('not implemented'); }
    async listByTenant(tenantId)                         { throw new Error('not implemented'); }
    async getByUsername(username)                        { throw new Error('not implemented'); }
    async getByApiKeyHash(hash)                          { throw new Error('not implemented'); }
    async remove(id)                                     { throw new Error('not implemented'); }
    async addUser(accountId, username, apikeyHash, apikeyEncrypted) { throw new Error('not implemented'); }
    async removeUser(accountId, username)                { throw new Error('not implemented'); }
    /** Replaces users[username].roles (the user must exist). Returns the account. */
    async setUserRoles(accountId, username, roles)       { throw new Error('not implemented'); }
    /** Appends a managed API key to users[username].apikeys (the user must exist). */
    async addUserApiKey(accountId, username, key)        { throw new Error('not implemented'); }
    /** Sets fields of one managed key in place (atomic per key, no read-modify-write of the list). */
    async updateUserApiKey(accountId, username, keyId, patch) { throw new Error('not implemented'); }
    /** Sets (or, with null, removes) `llmLimits[adapterId]` — how much the Account may use of an LLM. Returns the account. */
    async setLlmLimits(accountId, adapterId, limits)    { throw new Error('not implemented'); }
}
