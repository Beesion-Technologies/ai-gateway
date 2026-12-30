// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationKeycloakBase = require('./AuthenticationKeycloakBase');

/**
 * AuthenticationKeycloakBasicAdapter — Basic Auth validated against Keycloak.
 *
 * Flow:
 *   1. Extract credentials from Authorization: Basic base64(username:password)
 *   2. Exchange credentials for a JWT via Keycloak password grant
 *   3. Verify JWT signature with JWKS (cached) — same as Bearer adapter
 *   4. Validate exp + iss
 *   5. Return enriched principal: all JWT claims + normalized roles[]
 *
 * Security:
 *   The JWT signature is always verified against Keycloak's JWKS — a
 *   successful token exchange alone is not sufficient. This ensures the
 *   token has not been tampered with and was issued by the expected realm.
 *
 * Token caching:
 *   The password-grant exchange (a real network round-trip to Keycloak) is
 *   cached in-memory per `username:password`, until shortly before the
 *   issued token's own `exp` claim (30s safety margin) — NOT governed by
 *   `cacheTtlMs` (that's JWKS-only, see AuthenticationJwtBase). Without this,
 *   every single RPC call re-authenticates from scratch: a connection like
 *   blz-agent-server's own httpsse client re-sends Basic credentials on
 *   every POST /rpc (see AiGatewayClientHttpSse.js), and a tool-listing loop
 *   (AiExecutionService.buildMcpTools(), one mcpGetTool() per tool) can fire
 *   dozens of these in quick succession — any single transient Keycloak
 *   hiccup among them surfaces as a hard-to-reproduce 401 on an unrelated
 *   RPC method. Caching removes that whole class of flakiness and cuts load
 *   on Keycloak.
 *
 * Usage:
 *   new AuthenticationKeycloakBasicAdapter({
 *     host:         'https://keycloak.example.com',
 *     realm:        'my-realm',
 *     clientId:     'mcp-gateway',
 *     clientSecret: 'mcp-gateway-secret',
 *     // optional:
 *     clientRoles: 'my-client-id',
 *     cacheTtlMs:  600_000
 *   })
 *
 * Client sends:
 *   Authorization: Basic base64(username:password)
 *
 * GatewayFactory config:
 *   authentication:
 *     adapter:      keycloak-basic
 *     host:         http://localhost:8080
 *     realm:        lab-users
 *     clientId:     mcp-gateway
 *     clientSecret: mcp-gateway-secret
 */
module.exports = class AuthenticationKeycloakBasicAdapter extends AuthenticationKeycloakBase {

  constructor(opts) {
    super(opts);
    this._tokenCache = new Map();   // `${username}:${password}` -> { principal, expiresAt }
    this._exchanges = new Map(); // credentials → their exchange in flight
  }

  async authenticate(headers) {
    // 1. Extract Basic credentials
    const authHeader = headers['authorization'] || headers['Authorization'] || '';
    if (!authHeader.startsWith('Basic ')) {
      return { valid: false, reason: 'Unauthorized: missing Basic credentials' };
    }

    let username, password;
    try {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const colon   = decoded.indexOf(':');
      if (colon === -1) throw new Error('malformed');
      username = decoded.slice(0, colon);
      password = decoded.slice(colon + 1);
      if (!username || !password) throw new Error('empty credentials');
    } catch {
      return { valid: false, reason: 'Unauthorized: malformed Basic credentials' };
    }

    // 1.5. Cached token from a previous call with the same credentials —
    // see class docstring's "Token caching" section for why this exists.
    const cacheKey = `${username}:${password}`;
    const cached = this._tokenCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return { valid: true, principal: cached.principal };
    }

    // 2. One exchange per credentials, however many requests wait for it.
    let exchange = this._exchanges.get(cacheKey);
    if (!exchange) {
      exchange = this._exchange(cacheKey, username, password).finally(() => this._exchanges.delete(cacheKey));
      this._exchanges.set(cacheKey, exchange);
    }
    return exchange;
  }

  /** Exchanges credentials for a JWT via Keycloak password grant and verifies its signature and claims. */
  async _exchange(cacheKey, username, password) {
    try {
      const token = await this._passwordGrant(username, password);
      const principal = await this._verifyJwt(token);
      this._cacheToken(cacheKey, token, principal);
      return { valid: true, principal };
    } catch (err) {
      return { valid: false, reason: `Unauthorized: ${err.message}` };
    }
  }

  /**
   * Caches `principal` until shortly before the token's own `exp` claim
   * (30s safety margin, so a call right at the boundary never uses a token
   * Keycloak would already reject). Falls back to a conservative 60s TTL if
   * the token has no `exp` (shouldn't happen for a real Keycloak token, but
   * _validateClaims() only rejects a missing `exp` as "never expires", not
   * as invalid — see AuthenticationJwtBase._validateClaims()).
   *
   * @param {string} cacheKey
   * @param {string} token - Raw JWT, already verified by the caller.
   * @param {object} principal
   */
  _cacheToken(cacheKey, token, principal) {
    const payload = this._decodeBase64Json(token.split('.')[1]);
    const safetyMarginMs = 30_000;
    const expiresAt = payload.exp
      ? (payload.exp * 1000) - safetyMarginMs
      : Date.now() + 60_000;
    if (this._tokenCache.size >= 10000) this._tokenCache.delete(this._tokenCache.keys().next().value);
    this._tokenCache.set(cacheKey, { principal, expiresAt: Math.max(expiresAt, Date.now()) });
  }

  // ─── Token exchange ─────────────────────────────────────────────────────────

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
};