// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AuthenticationService — base port for Auth A validation.
 *
 * All adapters must implement authenticate(headers) and return
 * a consistent AuthResult regardless of the underlying IDP.
 *
 * AuthResult:
 *   {
 *     valid:      boolean,
 *     principal?: {
 *       sub:    string,          — subject (user/client id)
 *       roles:  string[],        — roles extracted from the token
 *       ...claims                — all other JWT claims (email, name, exp, iss, aud, ...)
 *     },
 *     reason?:  string           — human-readable error (only when valid: false)
 *   }
 *
 * Implementations:
 *   AuthenticationLocalAdapter     — static bearer / basic / apikey
 *   AuthenticationKeycloakAdapter  — JWT signed by Keycloak (JWKS + cache)
 *   AuthenticationAzureAdAdapter   — JWT signed by Azure Entra ID (JWKS + cache)
 *   AuthenticationMockAdapter      — hardcoded principal for tests
 */
module.exports = class AuthenticationService {

  /**
   * Validates the incoming request headers and returns an AuthResult.
   *
   * @param {object} headers   - Raw HTTP headers from the incoming request
   * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
   */
  async authenticate(headers) {
    throw new Error(`${this.constructor.name} must implement authenticate(headers)`);
  }

  /**
   * Extracts the raw Bearer token string from an Authorization header.
   * Returns null if the header is missing or not a Bearer token.
   *
   * @param {object} headers
   * @returns {string|null}
   */
  _extractBearer(headers) {
    const authHeader = headers['authorization'] || headers['Authorization'] || '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    return token || null;
  }
};