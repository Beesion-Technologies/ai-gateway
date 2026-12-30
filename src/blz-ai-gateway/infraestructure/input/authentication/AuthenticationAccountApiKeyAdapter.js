// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const crypto = require('crypto');
const AuthenticationService = require('../../../application/core/AuthenticationService');

/**
 * AuthenticationAccountApiKeyAdapter — authenticates a request against a
 * per-user Account API key (see AccountService.resolveUserByApiKey).
 *
 * Unlike AuthenticationLocalAdapter's 'apikey' type — a single shared secret
 * that resolves every caller to the same generic principal — each Account
 * user has their own key, so a successful match identifies exactly which
 * user made the call. This does not replace JWT-based authentication; it's
 * meant for endpoints that don't propagate a JWT identity today (e.g.
 * POST /llm/call), where the caller previously could only be authenticated
 * as an anonymous shared "service" identity.
 *
 * Usage:
 *   new AuthenticationAccountApiKeyAdapter({
 *     header: 'X-Api-Key',
 *     accountService
 *   })
 *
 * With `header: 'Authorization'` the key is read the way OpenAI clients send
 * theirs — `Authorization: Bearer <key>` — so an OpenAI SDK can use a gateway
 * key unchanged (see the /v1/chat/completions endpoint).
 */
module.exports = class AuthenticationAccountApiKeyAdapter extends AuthenticationService {

  /**
   * @param {object} opts
   * @param {string} [opts.header='x-api-key'] - Header carrying the plaintext user API key.
   * @param {object} opts.accountService       - AccountService instance.
   */
  constructor({ header = 'x-api-key', accountService } = {}) {
    super();
    this._header        = header.toLowerCase();
    this._accountService = accountService;
  }

  async authenticate(headers) {
    let presented = Object.entries(headers).find(([k]) => k.toLowerCase() === this._header)?.[1];
    if (presented && this._header === 'authorization') presented = presented.replace(/^Bearer\s+/i, '').trim();
    if (!presented)
      return { valid: false, reason: `Unauthorized: missing API key (header: ${this._header})` };

    const resolved = await this._accountService.resolveUserByApiKey(presented);
    if (!resolved)
      return { valid: false, reason: 'Unauthorized: invalid API key' };
    if (resolved.rejected)
      return { valid: false, reason: `Unauthorized: API key ${resolved.rejected}` };

    // credentialId: a stable, non-secret id of *this* key (not of the user) — lets usage records
    // and per-key limits (scope: credential) tell apart the keys of one user. Managed keys use
    // their id (stable across rotations); the legacy single key, a hash of the secret.
    const credentialId = resolved.credentialId ?? `ak_${crypto.createHash('sha256').update(presented).digest('hex').slice(0, 12)}`;
    const principal = { sub: resolved.username, roles: [], credentialId };
    if (resolved.scopes) principal.scopes = resolved.scopes;
    if (resolved.rolesLimited) principal.rolesLimited = true;
    // Keycloak's shape: where IdentityResolver reads the roles of every principal.
    if (resolved.roles?.length) {
      principal.roles = resolved.roles;
      principal.realm_access = { roles: resolved.roles };
    }
    return { valid: true, principal };
  }
};
