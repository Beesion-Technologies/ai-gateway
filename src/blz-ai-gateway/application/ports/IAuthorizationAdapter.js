// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * application/ports/auth/index.js
 *
 * Auth port — owned by the application core.
 * Implementation lives in infraestructure/output/auth/AuthAdapters.js.
 *
 * Contract:
 *   - authenticate() MUST NOT throw. Return { valid: false, error } on any failure.
 *   - isAllowed()    MUST NOT throw. Return false on any failure.
 */
module.exports = class IAuthorizationAdapter {

    /**
     * Authenticates an incoming Hapi request.
     * @param {object} request - Raw Hapi request.
     * @returns {Promise<{ valid: boolean, identity?: Identity, error?: string }>}
     *
     * @typedef  {object}   Identity
     * @property {string}   sub     - Subject identifier (role name, user id, etc.)
     * @property {string[]} roles   - Resolved gateway role names
     * @property {object}   claims  - Full token claims (for OPA / fine-grained authz)
     */
    async authenticate(request) {
        return { valid: true, identity: { sub: 'anonymous', roles: ['*'], claims: {} } };
    }

    /**
     * Checks whether an identity may perform an action on a resource.
     * @param {{ identity: Identity, action: string, resource: string }} opts
     *   action: 'tool.call' | 'skill.execute' | 'resource.read' | 'prompt.get'
     * @returns {Promise<boolean>}
     */
    async isAllowed({ identity, action, resource }) {
        return true;
    }

    /**
     * Resolves the primary gateway role string from an identity.
     * Used where AuthorizationService expects a single role string.
     * @returns {string}
     */
    resolveRole(identity) {
        return identity?.roles?.[0] ?? '*';
    }
}