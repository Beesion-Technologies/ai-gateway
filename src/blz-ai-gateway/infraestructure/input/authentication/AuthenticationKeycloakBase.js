// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationJwtBase = require('./AuthenticationJwtBase');

/**
 * AuthenticationKeycloakBase — Keycloak-specific JWT verification.
 *
 * Extends AuthenticationJwtBase with:
 *   - Static JWKS URL from {host}/realms/{realm}/protocol/openid-connect/certs
 *   - Issuer validation: {host}/realms/{realm}
 *   - Role extraction from realm_access.roles (+ optional client-level roles)
 *   - Password grant helper for Basic auth subclass
 *
 * Subclasses:
 *   AuthenticationKeycloakAdapter      — Bearer token
 *   AuthenticationKeycloakBasicAdapter — Basic auth → password grant → JWT
 */
class AuthenticationKeycloakBase extends AuthenticationJwtBase {

  /**
   * @param {object} opts
   * @param {string} opts.host                 - Keycloak base URL (no trailing slash)
   * @param {string} opts.realm                - Keycloak realm name
   * @param {string} [opts.clientId]           - Client ID (required for Basic adapter)
   * @param {string} [opts.clientSecret]       - Client secret (required for Basic adapter)
   * @param {string} [opts.clientRoles]        - Client ID to also extract client-level roles from
   * @param {string} [opts.issuer]             - Override expected `iss` claim
   * @param {number} [opts.cacheTtlMs=600000]  - JWKS cache TTL in ms
   */
  constructor({ host, realm, clientId, clientSecret, clientRoles, issuer, cacheTtlMs = 600_000 }) {
    super({ cacheTtlMs });
    this._host         = (host || '').replace(/\/+$/, '');
    this._realm        = realm;
    this._clientId     = clientId;
    this._clientSecret = clientSecret;
    this._jwksUrl      = `${this._host}/realms/${realm}/protocol/openid-connect/certs`;
    this._tokenUrl     = `${this._host}/realms/${realm}/protocol/openid-connect/token`;
    this._issuer       = issuer || `${this._host}/realms/${realm}`;
    this._clientRoles  = clientRoles || null;
  }

  // ─── AuthenticationJwtBase overrides ──────────────────────────────────────

  async _getJwksUrl() {
    return this._jwksUrl;   // static — no metadata fetch needed for Keycloak
  }

  _validateClaims(payload) {
    super._validateClaims(payload);   // exp + iat
    if (this._issuer && payload.iss !== this._issuer)
      throw new Error(`invalid issuer: expected "${this._issuer}", got "${payload.iss}"`);
  }

  _buildPrincipal(payload) {
    const realmRoles  = payload.realm_access?.roles || [];
    const clientRoles = this._clientRoles
      ? (payload.resource_access?.[this._clientRoles]?.roles || [])
      : [];
    const roles = [...new Set([...realmRoles, ...clientRoles])];
    return { ...payload, roles };
  }

  // ─── Password grant (used by BasicAdapter) ─────────────────────────────────

  async _passwordGrant(username, password) {
    const body = new URLSearchParams({
      grant_type:    'password',
      client_id:     this._clientId,
      client_secret: this._clientSecret,
      username,
      password
    });

    const res = await fetch(this._tokenUrl, {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    body.toString(),
      signal:  AbortSignal.timeout(10000)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const msg = err.error_description || err.error || `HTTP ${res.status}`;
      throw new Error(`Keycloak authentication failed: ${msg}`);
    }

    const data = await res.json();
    if (!data.access_token) throw new Error('Keycloak returned no access token');
    return data.access_token;
  }
}

module.exports = AuthenticationKeycloakBase;
