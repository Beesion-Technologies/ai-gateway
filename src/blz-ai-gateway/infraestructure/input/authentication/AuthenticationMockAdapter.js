// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationService = require('../../../application/core/AuthenticationService');

/**
 * AuthenticationMockAdapter — hardcoded authentication for tests.
 *
 * Always returns valid: true with a fixed principal.
 * No token validation is performed — any request passes.
 *
 * Use this adapter in unit/integration tests to bypass real IDP calls
 * while still exercising the full authentication flow in the adapter chain.
 *
 * Usage:
 *   new AuthenticationMockAdapter({
 *     sub:   'test-user',
 *     roles: ['admin', 'reader'],
 *     // any extra claims:
 *     email: 'test@example.com',
 *     name:  'Test User'
 *   })
 */
module.exports = class AuthenticationMockAdapter extends AuthenticationService {

  /**
   * @param {object} opts                       - Any keys besides sub/roles are added to the principal as extra claims
   * @param {string}   [opts.sub='mock-user']   - Subject claim returned in principal
   * @param {string[]} [opts.roles=[]]          - Roles returned in principal
   */
  constructor({ sub = 'mock-user', roles = [], ...extraClaims } = {}) {
    super();
    this._principal = { sub, roles, ...extraClaims };
  }

  async authenticate(_headers) {
    return { valid: true, principal: this._principal };
  }
};