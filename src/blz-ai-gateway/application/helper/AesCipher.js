// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const BlzCryptography = require('@beesionllc/commons').BlzCryptography;
const { derive, PURPOSES } = require('./KeyDerivation.js');

const V2 = 'v2:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AesCipher — symmetric encryption at rest. The secret is supplied once at
 * construction (config, resolved from an env var) and never touches persistence.
 *
 * Shared by ApiKeyCipher (Tenant/Account LLM provider keys) and
 * SecureDataGuard (real ↔ substitute mappings of the Secure Data vault) —
 * both keyed by the same security.apiKeyEncryptionSecret.
 *
 * Formats:
 *  - `v2:<base64(iv | tag | ciphertext)>` — AES-256-GCM (Node `crypto`), random 96-bit IV,
 *    128-bit auth tag, key derived from the secret with HKDF-SHA256 for this use only
 *    (KeyDerivation). Every new value is written this way.
 *  - legacy — blz-cryptography's AES (CryptoJS passphrase mode: CBC without a MAC, MD5
 *    EVP_BytesToKey). Still decrypted, so nothing stored before stops working;
 *    `needsMigration()` flags it and scripts/reencrypt-secrets.js rewrites it as v2.
 *
 * `format: 'legacy'` (security.encryptionFormat) keeps writing the old format — only
 * for a rolling upgrade where replicas of a previous version must still read new values.
 */
module.exports = class AesCipher {

    /**
     * @param {string} secret - Shared secret. Required.
     * @param {{ format?: 'v2'|'legacy' }} [opts]
     */
    constructor(secret, { format = 'v2' } = {}) {
        if (!secret) throw new Error(`[${this.constructor.name}] secret is required`);
        if (!['v2', 'legacy'].includes(format)) throw new Error(`[${this.constructor.name}] format must be v2 or legacy`);
        this._secret = secret;
        this._format = format;
        this._key = derive(secret, PURPOSES.ENCRYPTION);
    }

    /** Whether a ciphertext was written by this class in the current format. */
    static isV2(ciphertext) {
        return typeof ciphertext === 'string' && ciphertext.startsWith(V2);
    }

    /**
     * @param {string} plaintext
     * @returns {string} ciphertext
     */
    encrypt(plaintext) {
        if (this._format === 'legacy') return BlzCryptography.encrypt(plaintext, this._secret, 'AES');
        const iv = crypto.randomBytes(IV_BYTES);
        const cipher = crypto.createCipheriv('aes-256-gcm', this._key, iv);
        const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
        return V2 + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    }

    /**
     * @param {string} ciphertext - v2 or legacy
     * @returns {string} plaintext
     * @throws {Error} on a tampered or foreign v2 value (the auth tag doesn't verify)
     */
    decrypt(ciphertext) {
        if (!AesCipher.isV2(ciphertext)) return BlzCryptography.decrypt(ciphertext, this._secret, 'AES');
        const raw = Buffer.from(ciphertext.slice(V2.length), 'base64');
        if (raw.length < IV_BYTES + TAG_BYTES) throw new Error(`[${this.constructor.name}] malformed ciphertext`);
        const decipher = crypto.createDecipheriv('aes-256-gcm', this._key, raw.subarray(0, IV_BYTES));
        decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
        try {
            return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
        } catch {
            throw new Error(`[${this.constructor.name}] ciphertext failed authentication (wrong secret or tampered value)`);
        }
    }

    /** Whether a stored value is still in the legacy format (scripts/reencrypt-secrets.js). */
    needsMigration(ciphertext) {
        return this._format === 'v2' && typeof ciphertext === 'string' && !AesCipher.isV2(ciphertext);
    }
};
