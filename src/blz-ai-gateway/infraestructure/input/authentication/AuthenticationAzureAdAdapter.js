// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationJwtBase = require('./AuthenticationJwtBase');

/**
 * AuthenticationAzureAdAdapter — JWT validation against Azure Entra ID v2.
 *
 * Extends AuthenticationJwtBase with:
 *   - Dynamic JWKS URL resolved from OIDC metadata endpoint (cached)
 *   - Issuer validation: https://login.microsoftonline.com/{tenantId}/v2.0
 *   - Optional audience validation
 *   - Role extraction from payload.roles (Entra ID app roles)
 *
 * Flow:
 *   1. Extract Bearer token from Authorization header
 *   2. Resolve JWKS URL from OIDC metadata (first call only, then cached)
 *   3. Verify JWT signature with JWKS (cached by kid)
 *   4. Validate exp, iat, iss, aud (if configured)
 *   5. Return enriched principal: all JWT claims + normalized roles[]
 *
 * Usage:
 *   new AuthenticationAzureAdAdapter({
 *     tenantId:   'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
 *     // optional:
 *     audience:   'api://my-app-id',
 *     cacheTtlMs: 600_000
 *   })
 */
module.exports = class AuthenticationAzureAdAdapter extends AuthenticationJwtBase {

  /**
   * @param {object} opts
   * @param {string} opts.tenantId              - Azure AD tenant ID (GUID)
   * @param {string} [opts.audience]            - Expected `aud` claim (e.g. 'api://my-app-id')
   * @param {number} [opts.cacheTtlMs=600000]   - JWKS cache TTL in ms (default 10 min)
   */
  constructor({ tenantId, audience, cacheTtlMs = 600_000 }) {
    super({ cacheTtlMs });
    this._tenantId  = tenantId;
    this._audience  = audience || null;
    this._metaUrl   = `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`;
    this._issuer    = `https://login.microsoftonline.com/${tenantId}/v2.0`;
    this._jwksUrl   = null;   // resolved lazily from metadata
  }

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

  // ─── AuthenticationJwtBase overrides ──────────────────────────────────────

  async _getJwksUrl() {
    if (!this._jwksUrl) await this._resolveMetadata();
    return this._jwksUrl;
  }

  _validateClaims(payload) {
    super._validateClaims(payload);   // exp + iat

    if (payload.iss !== this._issuer)
      throw new Error(`invalid issuer: expected "${this._issuer}", got "${payload.iss}"`);

    if (this._audience) {
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!aud.includes(this._audience))
        throw new Error(`invalid audience: "${this._audience}" not found in token`);
    }
  }

  _buildPrincipal(payload) {
    const roles = Array.isArray(payload.roles) ? payload.roles : [];
    return { ...payload, roles };
  }

  // ─── Metadata resolution ───────────────────────────────────────────────────

  async _resolveMetadata() {
    const res = await fetch(this._metaUrl, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`failed to fetch Entra ID OIDC metadata: ${res.status}`);
    const meta     = await res.json();
    this._jwksUrl  = meta.jwks_uri;
    this._issuer   = meta.issuer || this._issuer;   // canonical issuer from metadata
  }
};
