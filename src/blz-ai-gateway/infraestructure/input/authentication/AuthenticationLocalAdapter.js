// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationService = require('../../../application/core/AuthenticationService');

/**
 * AuthenticationLocalAdapter — static credential validation (no IDP required).
 *
 * Validates incoming requests against a fixed credential configured at
 * construction time. Suitable for internal services, simple deployments,
 * or when an external IDP is not available.
 *
 * On success, principal contains only { sub, roles } since there is no
 * JWT payload to enrich from — sub defaults to the configured username or
 * 'service', and roles defaults to the configured roles or [].
 *
 * Usage:
 *   new AuthenticationLocalAdapter({
 *     type: 'bearer',
 *     token: 'xxx',
 *     principal: { sub: 'my-service', roles: ['caller'] }
 *   })
 *
 *   new AuthenticationLocalAdapter({
 *     type: 'basic',
 *     username: 'admin',
 *     password: 'secret',
 *     principal: { sub: 'admin', roles: ['admin'] }
 *   })
 *
 *   new AuthenticationLocalAdapter({
 *     type: 'apikey',
 *     header: 'X-Api-Key',
 *     value: 'xxx',
 *     principal: { sub: 'api-client', roles: ['reader'] }
 *   })
 */
module.exports = class AuthenticationLocalAdapter extends AuthenticationService {

  /**
   * @param {object} opts
   * @param {string} opts.type                  - 'bearer' | 'basic' | 'apikey'
   * @param {string} [opts.token]               - bearer token value
   * @param {string} [opts.username]            - basic auth username
   * @param {string} [opts.password]            - basic auth password
   * @param {string} [opts.header]              - apikey header name
   * @param {string} [opts.value]               - apikey header value
   * @param {object} [opts.principal={}]        - principal to return on success
   * @param {string} [opts.principal.sub]
   * @param {string[]} [opts.principal.roles=[]]
   */
  constructor({ type, token, username, password, header, value, principal = {} }) {
    super();
    this._type      = type;
    this._token     = token;
    this._username  = username;
    this._password  = password;
    this._header    = header;
    this._value     = value;
    this._principal = {
      sub:   principal.sub   || username || 'service',
      roles: principal.roles || [],
      ...principal
    };
  }

  /**
   * Lower-case names of the header(s) carrying this adapter's static credential.
   * A local credential is the receiving server's own shared secret, never the
   * caller's identity — a server that forwards its inbound headers downstream
   * (McpRestServer → backend REST API) strips these so the secret never leaves it.
   * @returns {string[]}
   */
  get credentialHeaders() {
    if (this._type === 'apikey') return this._header ? [this._header.toLowerCase()] : [];
    return ['authorization'];
  }

  async authenticate(headers) {
    const authHeader = headers['authorization'] || headers['Authorization'] || '';

    switch (this._type) {

      case 'bearer': {
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        if (!token || token !== this._token)
          return { valid: false, reason: 'Unauthorized: invalid or missing Bearer token' };
        return { valid: true, principal: this._principal };
      }

      case 'basic': {
        const b64     = authHeader.startsWith('Basic ') ? authHeader.slice(6) : null;
        const decoded = b64 ? Buffer.from(b64, 'base64').toString() : '';
        const [u, p]  = decoded.split(':');
        if (u !== this._username || p !== this._password)
          return { valid: false, reason: 'Unauthorized: invalid or missing Basic credentials' };
        return { valid: true, principal: this._principal };
      }

      case 'apikey': {
        const headerName = (this._header || '').toLowerCase();
        const value      = Object.entries(headers).find(([k]) => k.toLowerCase() === headerName)?.[1];
        if (!value || value !== this._value)
          return { valid: false, reason: `Unauthorized: invalid or missing API key (header: ${this._header})` };
        return { valid: true, principal: this._principal };
      }

      default:
        return { valid: false, reason: `Unauthorized: unknown auth type "${this._type}"` };
    }
  }
};