// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IAuthorizationAdapter = require('../../../application/ports/IAuthorizationAdapter.js');

/**
 * JwtOidcAuthorizationAdapter — validates Bearer JWTs from any OIDC provider.
 *
 * Supports: Keycloak · Microsoft Entra ID · Okta · Auth0 · AWS Cognito
 *
 * Authentication: validates JWT signature against the provider JWKS endpoint.
 * Authorization:  delegates to an injected authzAdapter or AuthorizationService.
 *
 * Dependencies (install separately):
 *   npm install jose
 *
 * @param {object} opts
 * @param {string}   opts.issuer                        - OIDC issuer URL.
 * @param {string}   opts.audience                      - Expected JWT audience claim.
 * @param {string}   [opts.roleClaim='gateway_roles']   - JWT claim containing role(s).
 * @param {object}   [opts.authorizationService=null]   - AuthorizationService for authz.
 * @param {object}   [opts.authzAdapter=null]           - Explicit authz adapter (takes precedence).
 */
class JwtOidcAuthorizationAdapter extends IAuthorizationAdapter {

    constructor({ issuer, audience, roleClaim = 'gateway_roles', authorizationService = null, authzAdapter = null }) {
        super();
        if (!issuer)   throw new Error('[JwtOidcAuthorizationAdapter] issuer is required');
        if (!audience) throw new Error('[JwtOidcAuthorizationAdapter] audience is required');
        this._issuer       = issuer;
        this._audience     = audience;
        this._roleClaim    = roleClaim;
        this._svc          = authorizationService;
        this._authzAdapter = authzAdapter;
        this._jwks         = null; // lazy-loaded and cached by jose
    }

    async authenticate(request) {
        try {
            const { createRemoteJWKSet, jwtVerify } = require('jose');
            if (!this._jwks) {
                this._jwks = createRemoteJWKSet(new URL(`${this._issuer}/.well-known/jwks.json`));
            }
            const header = request?.headers?.authorization ?? '';
            if (!header.startsWith('Bearer ')) return { valid: false, error: 'Missing Bearer token' };
            const { payload } = await jwtVerify(header.slice(7), this._jwks, {
                issuer: this._issuer, audience: this._audience,
            });
            const raw   = payload[this._roleClaim];
            const roles = Array.isArray(raw) ? raw : (raw ? [raw] : ['*']);
            return { valid: true, identity: { sub: payload.sub, roles, claims: payload } };
        } catch (err) { return { valid: false, error: err.message }; }
    }

    async isAllowed({ identity, action, resource }) {
        if (this._authzAdapter) return this._authzAdapter.isAllowed({ identity, action, resource });
        if (this._svc) {
            const roles = identity?.roles ?? [];
            try {
                if (action === 'tool.call')     return await this._svc.isToolAllowed(resource, roles);
                if (action === 'skill.execute') return await this._svc.isSkillAllowed(resource, roles);
            } catch { return false; }
        }
        return true;
    }

    resolveRole(identity) { return identity?.roles?.[0] ?? '*'; }
}

module.exports = JwtOidcAuthorizationAdapter;