// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationKeycloakBase = require('./AuthenticationKeycloakBase');

/**
 * AuthenticationKeycloakAdapter — JWT validation against Keycloak (Bearer token).
 *
 * Flow:
 *   1. Extract JWT from Authorization: Bearer <token>
 *   2. Verify signature with JWKS (cached)
 *   3. Validate exp + iss
 *   4. Return enriched principal: all JWT claims + normalized roles[]
 *
 * Usage:
 *   new AuthenticationKeycloakAdapter({
 *     host:         'https://keycloak.example.com',
 *     realm:        'my-realm',
 *     clientId:     'mcp-gateway',
 *     clientSecret: 'mcp-gateway-secret',
 *     // optional:
 *     clientRoles: 'my-client-id',
 *     cacheTtlMs:  600_000
 *   })
 */
module.exports = class AuthenticationKeycloakAdapter extends AuthenticationKeycloakBase {

  async authenticate(headers) {
    const token = this._extractBearer(headers);
    if (!token) return { valid: false, reason: 'Unauthorized: missing Bearer token' };

    try {
      const principal = await this._verifyJwt(token);
      return { valid: true, principal };
    } catch (err) {
      return { valid: false, reason: `Unauthorized: ${err.message}` };
    }
  }
};