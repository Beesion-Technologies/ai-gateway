// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AesCipher = require('./AesCipher.js');

/**
 * ApiKeyCipher — encrypts/decrypts API keys at rest using blz-cryptography's
 * AES support (see AesCipher). The secret is supplied once at construction
 * (config, resolved from an env var) and never touches persistence —
 * Tenant/Account repositories only ever see/store the ciphertext this class
 * produces.
 */
module.exports = class ApiKeyCipher extends AesCipher {};
