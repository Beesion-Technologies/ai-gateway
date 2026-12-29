// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const crypto                = require('crypto');
const AuthenticationService = require('../../../application/core/AuthenticationService');

/**
 * AuthenticationJwtBase — shared JWT verification infrastructure for all JWT-based adapters.
 *
 * Provides:
 *   - JWT signature verification via crypto.verify
 *   - JWKS fetching and in-memory caching by kid
 *   - Base64url decoding and algorithm mapping
 *
 * Subclasses must implement:
 *   - _getJwksUrl()          → string   — JWKS endpoint URL (static or resolved from metadata)
 *   - _validateClaims(payload)           — throw on invalid claims (iss, exp, aud, ...)
 *   - _buildPrincipal(payload) → object  — extract roles + enrich principal from JWT payload
 *   - authenticate(headers)  → AuthResult
 *
 * Hierarchy:
 *   AuthenticationJwtBase
 *       ├── AuthenticationKeycloakBase      (iss = host/realms/realm, roles from realm_access)
 *       │       ├── AuthenticationKeycloakAdapter       (Bearer token)
 *       │       └── AuthenticationKeycloakBasicAdapter  (Basic → password grant → JWT)
 *       ├── AuthenticationAzureAdAdapter    (iss = login.microsoftonline.com, roles from payload.roles)
 *       └── AuthenticationOidcAdapter       (any OIDC issuer, JWKS by discovery, configurable roles claim)
 */
class AuthenticationJwtBase extends AuthenticationService {

  constructor({ cacheTtlMs = 600_000 } = {}) {
    super();
    this._cacheTtlMs  = cacheTtlMs;
    this._keyCache    = new Map();   // kid → KeyObject
    this._cacheExpiry = 0;
  }

  // ─── JWT verification ──────────────────────────────────────────────────────

  /**
   * Verifies a raw JWT string and returns the enriched principal.
   * Subclasses call this after extracting the token from headers.
   *
   * @param {string} token - Raw JWT string
   * @returns {Promise<object>} principal
   */
  async _verifyJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('malformed JWT');

    const header  = this._decodeBase64Json(parts[0]);
    const payload = this._decodeBase64Json(parts[1]);

    // 1. Claim validation first — fast fail before any network call
    this._validateClaims(payload);

    // 2. Signing key from cache or JWKS endpoint
    const key = await this._getKey(header.kid);

    // 3. Signature verification
    const signingInput = `${parts[0]}.${parts[1]}`;
    const signature    = Buffer.from(parts[2], 'base64url');

    const valid = crypto.verify(
      this._algorithmToHash(header.alg),
      Buffer.from(signingInput),
      key,
      signature
    );
    if (!valid) throw new Error('invalid JWT signature');

    // 4. Principal extraction (subclass responsibility)
    return this._buildPrincipal(payload);
  }

  /**
   * Validates JWT claims. Must be overridden by subclasses to check
   * issuer, expiry, audience and any other claims specific to the IDP.
   *
   * @param {object} payload - Decoded JWT payload
   */
  _validateClaims(payload) {
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now)
      throw new Error('token expired');
    if (payload.iat && payload.iat > now + 60)
      throw new Error('token issued in the future');
  }

  /**
   * Builds the principal from the JWT payload.
   * Must be overridden by subclasses to extract IDP-specific roles and claims.
   *
   * @param {object} payload - Decoded JWT payload
   * @returns {object} principal
   */
  _buildPrincipal(payload) {
    return { ...payload, roles: [] };
  }

  // ─── JWKS key management ───────────────────────────────────────────────────

  /**
   * Returns the JWKS endpoint URL.
   * Subclasses may resolve this lazily (e.g. Azure fetches it from OIDC metadata).
   *
   * @returns {Promise<string>}
   */
  async _getJwksUrl() {
    throw new Error(`${this.constructor.name} must implement _getJwksUrl()`);
  }

  async _getKey(kid) {
    if (this._keyCache.has(kid) && Date.now() < this._cacheExpiry) {
      return this._keyCache.get(kid);
    }

    await this._refreshJwks();

    if (!this._keyCache.has(kid)) {
      throw new Error(`no public key found for kid "${kid}"`);
    }
    return this._keyCache.get(kid);
  }

  async _refreshJwks() {
    const jwksUrl = await this._getJwksUrl();
    const res     = await fetch(jwksUrl);
    if (!res.ok) throw new Error(`failed to fetch JWKS (${res.status}): ${jwksUrl}`);

    const { keys } = await res.json();
    this._keyCache.clear();

    for (const jwk of keys) {
      if (jwk.use && jwk.use !== 'sig') continue; // keys without `use` (some IdPs omit it) can sign
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      this._keyCache.set(jwk.kid, key);
    }

    this._cacheExpiry = Date.now() + this._cacheTtlMs;
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────

  _decodeBase64Json(str) {
    try {
      return JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
    } catch {
      throw new Error('malformed JWT segment');
    }
  }

  _algorithmToHash(alg = 'RS256') {
    const map = {
      RS256: 'SHA256', RS384: 'SHA384', RS512: 'SHA512',
      ES256: 'SHA256', ES384: 'SHA384', ES512: 'SHA512'
    };
    const hash = map[alg];
    if (!hash) throw new Error(`unsupported JWT algorithm: ${alg}`);
    return hash;
  }
}

module.exports = AuthenticationJwtBase;
