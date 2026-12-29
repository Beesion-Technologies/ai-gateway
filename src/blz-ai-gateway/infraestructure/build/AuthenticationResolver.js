// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthenticationLocalAdapter        = require('../input/authentication/AuthenticationLocalAdapter.js');
const AuthenticationKeycloakAdapter     = require('../input/authentication/AuthenticationKeycloakAdapter.js');
const AuthenticationKeycloakBasicAdapter = require('../input/authentication/AuthenticationKeycloakBasicAdapter.js');
const AuthenticationAzureAdAdapter      = require('../input/authentication/AuthenticationAzureAdAdapter.js');
const AuthenticationOidcAdapter         = require('../input/authentication/AuthenticationOidcAdapter.js');
const AuthenticationMockAdapter         = require('../input/authentication/AuthenticationMockAdapter.js');

/**
 * AuthenticationResolver — builds an AuthenticationService from an
 * `authentication: { adapter, ... }` config block.
 *
 * GatewayFactory has its own copy of this same adapter-resolution logic
 * (wired into AiGateway's http/httpSse/webSocket transports already). This
 * module exists so the OTHER factories that expose HTTP transports —
 * AgentServerFactory, McpRestServerFactory — can wire the exact same
 * `authentication.adapter: 'local', type: 'apikey'` config and get
 * identical behavior, instead of each surface inventing its own scheme.
 *
 * Usage (simple shared API key, the common case):
 *   authentication:
 *     adapter: local
 *     type:    apikey
 *     header:  X-Api-Key
 *     value:   $BEE_AI_APY_KEY
 */
module.exports = class AuthenticationResolver {

  /**
   * @param {object} [cfg={}] - the `authentication` config block. `adapter`
   *   defaults to 'none' — returns null (open access), same default as
   *   every other axis in this codebase.
   * @returns {import('../application/core/AuthenticationService')|null}
   */
  static build(cfg = {}) {
    const adapter = (cfg.adapter ?? 'none').toLowerCase();

    switch (adapter) {
      case 'none':
        return null;

      case 'local':
        this._require(cfg, ['type'], 'authentication.local');
        return new AuthenticationLocalAdapter({
          type:      cfg.type,
          token:     cfg.token,
          username:  cfg.username,
          password:  cfg.password,
          header:    cfg.header,
          value:     cfg.value,
          principal: cfg.principal ?? {}
        });

      case 'keycloak':
        this._require(cfg, ['host', 'realm'], 'authentication.keycloak');
        return new AuthenticationKeycloakAdapter({
          host: cfg.host, realm: cfg.realm, clientId: cfg.clientId,
          clientSecret: cfg.clientSecret, clientRoles: cfg.clientRoles,
          issuer: cfg.issuer, cacheTtlMs: cfg.cacheTtlMs
        });

      case 'keycloak-basic':
        this._require(cfg, ['host', 'realm', 'clientId', 'clientSecret'], 'authentication.keycloak-basic');
        return new AuthenticationKeycloakBasicAdapter({
          host: cfg.host, realm: cfg.realm, clientId: cfg.clientId,
          clientSecret: cfg.clientSecret, clientRoles: cfg.clientRoles,
          issuer: cfg.issuer, cacheTtlMs: cfg.cacheTtlMs
        });

      case 'azure-entra-id':
        this._require(cfg, ['tenantId'], 'authentication.azure-entra-id');
        return new AuthenticationAzureAdAdapter({
          tenantId: cfg.tenantId, audience: cfg.audience, cacheTtlMs: cfg.cacheTtlMs
        });

      case 'oidc':
        this._require(cfg, ['issuer'], 'authentication.oidc');
        return new AuthenticationOidcAdapter({
          issuer: cfg.issuer, audience: cfg.audience, rolesClaim: cfg.rolesClaim, discoveryUrl: cfg.discoveryUrl,
          algorithms: cfg.algorithms, cacheTtlMs: cfg.cacheTtlMs
        });

      case 'mock': {
        const { sub = 'mock-user', roles = [], ...extraClaims } = cfg;
        return new AuthenticationMockAdapter({ sub, roles, ...extraClaims });
      }

      default:
        throw new Error(
          `[AuthenticationResolver] Unknown authentication adapter "${adapter}". ` +
          `Available: none, local, keycloak, keycloak-basic, azure-entra-id, oidc, mock`
        );
    }
  }

  static _require(cfg, fields, name) {
    const missing = fields.filter(f => !cfg[f]);
    if (missing.length) throw new Error(`[AuthenticationResolver] "${name}" requires: ${missing.join(', ')}`);
  }
};
