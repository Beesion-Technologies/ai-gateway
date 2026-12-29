// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class ISecureDataVaultRepository {
    set Connection(_) {}
    async get(scopeId)                     { throw new Error('not implemented'); } // → ciphertext | null
    async save(scopeId, payload, ttlSeconds) { throw new Error('not implemented'); } // payload = ciphertext
    async delete(scopeId)                  { throw new Error('not implemented'); }
}
