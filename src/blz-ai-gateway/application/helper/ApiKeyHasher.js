// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const BlzCryptography = require('@beesionllc/commons').BlzCryptography;
const { derive, PURPOSES } = require('./KeyDerivation.js');

const V2 = 'h2:';

/**
 * ApiKeyHasher — one-way HMAC-SHA256 hash for per-user Account API keys.
 * Unlike ApiKeyCipher (reversible, used for LLM provider keys that must
 * be decrypted back to plaintext to call the provider), these keys are only
 * ever compared, never recovered — the plaintext is never stored.
 *
 * New hashes (`h2:<hex>`) use an HMAC key derived from the secret for this use only
 * (KeyDerivation), not the secret itself (also the AES passphrase). Hashes stored
 * before are still recognized: `candidates()` gives both forms, so authentication
 * tries the new one first and then the legacy one; rotating a key stores the new form.
 */
module.exports = class ApiKeyHasher {

    /**
     * @param {string} secret - Shared secret. Required.
     * @param {{ format?: 'v2'|'legacy' }} [opts] - legacy keeps writing old hashes (rolling upgrade)
     */
    constructor(secret, { format = 'v2' } = {}) {
        if (!secret) throw new Error('[ApiKeyHasher] secret is required');
        this._secret = secret;
        this._format = format === 'legacy' ? 'legacy' : 'v2';
        this._key = derive(secret, PURPOSES.API_KEY_HMAC);
    }

    /**
     * The hash stored for a new key.
     * @param {string} plainApiKey
     * @returns {string} hash
     */
    hash(plainApiKey) {
        return this._format === 'legacy' ? this.legacyHash(plainApiKey) : this.v2Hash(plainApiKey);
    }

    v2Hash(plainApiKey) {
        return V2 + crypto.createHmac('sha256', this._key).update(String(plainApiKey), 'utf8').digest('hex');
    }

    legacyHash(plainApiKey) {
        return BlzCryptography.encrypt(plainApiKey, this._secret, 'HMAC-SHA256');
    }

    /** Every hash a stored key may have, current format first (lookups). */
    candidates(plainApiKey) {
        const current = this.hash(plainApiKey);
        const other = this._format === 'legacy' ? this.v2Hash(plainApiKey) : this.legacyHash(plainApiKey);
        return [current, other];
    }
};
