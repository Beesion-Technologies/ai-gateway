// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationJwtBase = require('./AuthenticationJwtBase');

/**
 * AuthenticationOidcAdapter — Bearer JWT of any OpenID Connect provider, found by discovery
 * (`{issuer}/.well-known/openid-configuration` → jwks_uri): Auth0, Okta, Google, Cognito,
 * Keycloak, Entra ID, a corporate IdP… — what ai-gateway's jwtAuth did, plus audience and roles.
 *
 *   authentication:
 *     adapter: oidc
 *     issuer: https://login.acme.com/          # required — must equal the token's `iss` (and the discovery's)
 *     audience: api://ai-gateway                # optional — must be in `aud`
 *     rolesClaim: realm_access.roles            # optional — dot path to the roles (default: roles);
 *                                               # a space/comma separated string is split
 *     discoveryUrl: https://…/openid-configuration   # optional — when not under the issuer
 *     algorithms: [RS256, ES256]                # optional — accepted `alg` (default: RS256, ES256 and stronger)
 *     cacheTtlMs: 600000                        # JWKS cache (a key not in it refreshes it)
 *
 * Signature (JWKS), exp/iat (60 s skew for iat), iss, aud and alg are all checked; `none` and
 * HMAC algorithms are never accepted (the base only maps the RS and ES families).
 */
module.exports = class AuthenticationOidcAdapter extends AuthenticationJwtBase {

  constructor({ issuer, audience = null, rolesClaim = 'roles', discoveryUrl = null, algorithms = null, cacheTtlMs = 600_000, fetchImpl = null } = {}) {
    super({ cacheTtlMs });
    if (!issuer || typeof issuer !== 'string') throw new Error('[authentication.oidc] issuer is required');
    this._issuer = issuer;
    this._audience = audience || null;
    this._rolesClaim = String(rolesClaim || 'roles').split('.');
    this._discoveryUrl = discoveryUrl || `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    this._algorithms = Array.isArray(algorithms) && algorithms.length ? new Set(algorithms) : null;
    this._jwksUrl = null;
    this._fetch = fetchImpl ?? ((...a) => fetch(...a));
  }

  async authenticate(headers) {
    const token = this._extractBearer(headers);
    if (!token) return { valid: false, reason: 'Unauthorized: missing Bearer token' };
    try {
      const alg = this._decodeBase64Json(token.split('.')[0] ?? '').alg;
      if (this._algorithms && !this._algorithms.has(alg)) throw new Error(`algorithm ${alg} not accepted`);
      return { valid: true, principal: await this._verifyJwt(token) };
    } catch (err) {
      return { valid: false, reason: `Unauthorized: ${err.message}` };
    }
  }

  async _getJwksUrl() {
    if (!this._jwksUrl) {
      const res = await this._fetch(this._discoveryUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`failed to fetch the OIDC discovery document (${res.status})`);
      const meta = await res.json();
      if (meta.issuer && meta.issuer !== this._issuer) throw new Error(`the discovery document is for issuer "${meta.issuer}", not "${this._issuer}"`);
      if (!meta.jwks_uri) throw new Error('the discovery document has no jwks_uri');
      this._jwksUrl = meta.jwks_uri;
    }
    return this._jwksUrl;
  }

  _validateClaims(payload) {
    super._validateClaims(payload);
    if (payload.iss !== this._issuer) throw new Error(`invalid issuer: expected "${this._issuer}", got "${payload.iss}"`);
    if (this._audience) {
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!aud.includes(this._audience)) throw new Error(`invalid audience: "${this._audience}" not found in token`);
    }
  }

  _buildPrincipal(payload) {
    let value = payload;
    for (const k of this._rolesClaim) value = value?.[k];
    const roles = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(/[\s,]+/).filter(Boolean) : [];
    return { ...payload, roles };
  }
};
