// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthorizationServiceBuilder = require('./AuthorizationServiceBuilder.js');
const { AccessPolicy } = require('../../application/core/security/AccessPolicy.js');
const { ExternalAuthorization } = require('../../application/core/security/ModelAccess.js');
const log = require('../../application/helper/Log.js').get('AccessPolicyBuilder');

/**
 * Builds the AccessPolicy that McpGateway / AgentGateway apply on every tool call and
 * skill request when they are built on their own (McpGatewayBuilder, AgentGatewayBuilder
 * without AiGatewayBuilder): the same AuthorizationService repository (persistence
 * `authorization`), the config's `authorization:` seed and the `auth.adapter` when
 * `auth.enforce: true` — so using the core directly is not a way around RBAC.
 */
module.exports = class AccessPolicyBuilder {

    /**
     * @param {object} gf - GatewayFactory
     * @param {object} [opts]
     * @param {object} [opts.telemetry]
     * @returns {Promise<AccessPolicy>}
     */
    static async build(gf, { telemetry = null } = {}) {
        const authorizationService = new AuthorizationServiceBuilder().build({ dbPrefix: 'A2A', factory: gf });
        const seed = gf.buildAuthorizationSeed?.();
        if (seed) {
            await authorizationService.load(seed);
            log.info(`authorization seed loaded: ${seed.permissions.length} permissions, ${seed.roles.length} roles`);
        }
        const enforce = gf.config?.auth?.enforce === true;
        const external = enforce ? new ExternalAuthorization(gf.buildAuthorization({ authorizationService }), { enforce }) : null;
        return new AccessPolicy({ authorizationService, externalAuthorization: external, telemetry, strictApiKeys: AccessPolicy.strictApiKeys(gf.config) });
    }

    /**
     * What a builder applies: an explicit policy (or `false` = no RBAC, logged) wins;
     * otherwise one built from the factory.
     */
    static async resolve(gf, accessPolicy, component) {
        if (accessPolicy === false) {
            log.warn(`${component} built without an access policy: tool/skill calls are NOT authorized by roles`);
            return false;
        }
        return accessPolicy ?? AccessPolicyBuilder.build(gf);
    }
};
