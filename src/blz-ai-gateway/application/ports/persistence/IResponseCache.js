// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IResponseCache — where cached LLM responses live (exact response cache,).
 * Values are opaque strings (serialized, Secure Data-protected
 * responses); keys are already hashed and scoped by the caller.
 */
module.exports = class IResponseCache {
    /** @returns {Promise<string|null>} */
    async get(key) { throw new Error('not implemented'); }

    /** @returns {Promise<void>} */
    async set(key, value, ttlSeconds) { throw new Error('not implemented'); }

    /** @returns {Promise<void>} */
    async delete(key) { throw new Error('not implemented'); }

    async close() {}
};
