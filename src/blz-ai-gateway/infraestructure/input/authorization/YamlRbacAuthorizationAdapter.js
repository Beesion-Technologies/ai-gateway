// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IAuthorizationAdapter = require('../../../application/ports/IAuthorizationAdapter.js');

/**
 * YamlRbacAuthorizationAdapter — default authorization adapter.
 *
 * Reads the caller role from an HTTP header and delegates permission
 * checks to the existing AuthorizationService (YAML-based RBAC).
 * Zero behaviour change from the original header-based role system.
 *
 * Selected when config.auth.adapter = 'yaml-rbac' (default).
 *
 * @param {object} [opts]
 * @param {object} [opts.authorizationService]        - Existing AuthorizationService instance.
 * @param {string} [opts.roleHeader='x-gateway-role'] - HTTP header carrying the caller role.
 */
class YamlRbacAuthorizationAdapter extends IAuthorizationAdapter {

    constructor({ authorizationService = null, roleHeader = 'x-gateway-role' } = {}) {
        super();
        this._svc        = authorizationService;
        this._roleHeader = roleHeader;
    }

    async authenticate(request) {
        const role = request?.headers?.[this._roleHeader] || '*';
        return { valid: true, identity: { sub: role, roles: [role], claims: {} } };
    }

    async isAllowed({ identity, action, resource }) {
        if (!this._svc) return true;
        const roles = identity?.roles ?? [];
        try {
            switch (action) {
                case 'tool.call':     return await this._svc.isToolAllowed(resource, roles);
                case 'skill.execute': return await this._svc.isSkillAllowed(resource, roles);
                case 'resource.read': return (await this._svc.isResourceAllowed?.(resource, roles)) ?? true;
                case 'prompt.get':    return (await this._svc.isPromptAllowed?.(resource, roles))   ?? true;
                default:              return true;
            }
        } catch { return false; }
    }
}

module.exports = YamlRbacAuthorizationAdapter;