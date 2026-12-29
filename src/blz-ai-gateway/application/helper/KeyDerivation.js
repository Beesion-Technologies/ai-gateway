// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');

/**
 * KeyDerivation — one master secret (security.apiKeyEncryptionSecret), one key per use.
 *
 * HKDF-SHA256 (RFC 5869) with a fixed salt and the purpose as `info`, so the AES key,
 * the HMAC key of personal API keys and the privacy salt are independent: knowing one
 * of them (e.g. from a dump of anonymized aliases) says nothing about the others.
 */
const SALT = 'blz-ai-gateway/key-derivation/v1';

const PURPOSES = Object.freeze({
    ENCRYPTION: 'encryption:aes-256-gcm',
    API_KEY_HMAC: 'api-key-hash:hmac-sha256',
    PRIVACY_SALT: 'privacy:alias-salt',
});

/**
 * @param {string} secret - master secret
 * @param {string} purpose - one of PURPOSES
 * @param {number} [length=32]
 * @returns {Buffer}
 */
function derive(secret, purpose, length = 32) {
    if (!secret) throw new Error('[KeyDerivation] secret is required');
    if (!purpose) throw new Error('[KeyDerivation] purpose is required');
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.from(SALT), Buffer.from(purpose), length));
}

module.exports = { derive, PURPOSES };
