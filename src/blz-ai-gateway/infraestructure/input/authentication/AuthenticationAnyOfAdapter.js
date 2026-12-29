// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const AuthenticationService = require('../../../application/core/AuthenticationService');

/**
 * AuthenticationAnyOfAdapter — tries a list of AuthenticationService
 * adapters in order, succeeding on the first one that validates the
 * request. Lets a single transport accept more than one credential kind at
 * once instead of forcing a single scheme deployment-wide — e.g. a browser
 * web app sending the logged-in user's Keycloak Bearer JWT, and a
 * server-to-server/test caller sending a personal Account API key, against
 * the exact same endpoints.
 *
 * Built by GatewayFactory when `authentication.adapter` (or a per-transport
 * override) names more than one adapter joined with '+', e.g.
 * "keycloak+account-apikey" — see GatewayFactory._resolveAuthenticationAdapter.
 *
 * A request only fails once every adapter has rejected it. The surfaced
 * `reason` aggregates every adapter's own rejection reason (not just the
 * last one tried) — with only the last reason, a caller presenting a valid
 * credential of one kind but combined with the wrong adapter order/config
 * would see a misleading 401 (e.g. "missing API key" when they actually
 * sent a Bearer JWT that a *different*, earlier adapter in the chain
 * rejected for an unrelated reason — the real cause silently overwritten).
 */
module.exports = class AuthenticationAnyOfAdapter extends AuthenticationService {

  /**
   * @param {AuthenticationService[]} adapters
   */
  constructor(adapters = []) {
    super();
    if (!adapters.length) throw new Error('[AuthenticationAnyOfAdapter] requires at least one adapter');
    this._adapters = adapters;
  }

  async authenticate(headers) {
    const reasons = [];
    for (const adapter of this._adapters) {
      const result = await adapter.authenticate(headers);
      if (result.valid) return result;
      reasons.push(result.reason || 'Unauthorized');
    }
    return { valid: false, reason: reasons.join('; ') };
  }
};
