// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * LayeredCipher — moves secrets to an external provider without a big-bang migration:
 * new values are encrypted by `primary` (e.g. OpenBao transit, ciphertexts "vault:vN:…"),
 * values written before still decrypt with `legacy` (the AES cipher keyed by
 * security.apiKeyEncryptionSecret), until scripts/reencrypt-secrets.js rewrites them.
 */
module.exports = class LayeredCipher {

    /**
     * @param {{ encrypt(v): Promise<string>, decrypt(v): Promise<string> }} primary
     * @param {(value: string) => boolean} isPrimary - whether a ciphertext is primary's
     * @param {{ encrypt(v), decrypt(v) }|null} [legacy]
     */
    constructor(primary, isPrimary, legacy = null) {
        this._primary = primary;
        this._isPrimary = isPrimary;
        this._legacy = legacy;
    }

    async encrypt(plaintext) {
        return this._primary.encrypt(plaintext);
    }

    async decrypt(ciphertext) {
        if (this._isPrimary(ciphertext)) return this._primary.decrypt(ciphertext);
        if (!this._legacy) throw Object.assign(new Error('a value encrypted with security.apiKeyEncryptionSecret cannot be read: the secret is not configured'), { httpStatus: 503, code: 'SECRETS_UNAVAILABLE' });
        return this._legacy.decrypt(ciphertext);
    }

    /** Whether a stored value still needs re-encrypting with the primary provider. */
    needsMigration(ciphertext) {
        return typeof ciphertext === 'string' && !this._isPrimary(ciphertext);
    }
};
