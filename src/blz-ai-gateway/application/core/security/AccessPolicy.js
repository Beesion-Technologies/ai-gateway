// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ForbiddenError = require('../../helper/ForbiddenError.js');
const { CredentialScope } = require('./CredentialScope.js');

/**
 * Proof that a caller already ran the full check (Orchestrator does it before its
 * traces). A Symbol, so it can only come from code that imports this module — never
 * from a request's metadata or an RPC message.
 */
const PREAUTHORIZED = Symbol('blz-ai.access.preauthorized');

/**
 * AccessPolicy — authorization of tool calls and agent skills, in the core.
 *
 * The same checks the AiGateway facade used to apply (and only it): the API key's
 * `scopes.tools` (CredentialScope), the pluggable `auth.adapter` when enforced
 * (ExternalAuthorization) and the role grants (AuthorizationService). McpGateway.callTool
 * and AgentGateway.sendTask run it themselves, so a process that builds McpGateway /
 * AgentGateway with their builders and calls them directly gets the same RBAC as a
 * remote client of the gateway — there is no path around it by skipping the facade.
 *
 * Deny by default: no roles, or roles without a grant → 403 TOOL_FORBIDDEN / SKILL_FORBIDDEN.
 */
class AccessPolicy {

    /**
     * @param {object} deps
     * @param {object} deps.authorizationService - AuthorizationService (isToolAllowed / isSkillAllowed)
     * @param {object} [deps.externalAuthorization] - ExternalAuthorization (auth.adapter)
     * @param {object} [deps.telemetry]
     */
    constructor({ authorizationService, externalAuthorization = null, telemetry = null }) {
        if (!authorizationService) throw new Error('[AccessPolicy] authorizationService is required');
        this._authz = authorizationService;
        this._external = externalAuthorization;
        this._telemetry = telemetry;
    }

    setExternalAuthorization(externalAuthorization) { this._external = externalAuthorization; }
    setTelemetry(telemetry) { this._telemetry = telemetry; }

    /** @throws {ForbiddenError} 403 TOOL_FORBIDDEN / CREDENTIAL_SCOPE_DENIED */
    async requireTool(toolName, metadata = {}, { action = 'callTool' } = {}) {
        CredentialScope.require(metadata, 'tools', toolName);
        await this._external?.require('tool.call', toolName, metadata, 'TOOL_FORBIDDEN');
        const roles = metadata?.origin?.roles ?? [];
        if (!(await this._authz.isToolAllowed(toolName, roles, metadata))) {
            this._denied(toolName, action, roles);
            throw new ForbiddenError(`Roles "${roles}" are not allowed to call tool "${toolName}"`, 'TOOL_FORBIDDEN');
        }
    }

    /**
     * The tools of a list the caller may call: API key scopes and role grants, resolved once.
     * The external adapter isn't asked (a request per tool): it still decides on each call.
     */
    async filterTools(tools, metadata = {}) {
        const { tools: granted } = await this._authz.resolveGrants(metadata?.origin?.roles ?? []);
        const scopes = metadata?.origin?.scopes;
        return tools.filter(t => CredentialScope.allows(scopes, 'tools', t.name) && this._authz.matchesGrant(t.name, granted));
    }

    /** @throws {ForbiddenError} 403 SKILL_FORBIDDEN */
    async requireSkill(agentName, skill, metadata = {}, { action = 'sendTask' } = {}) {
        const resource = `${agentName}__${skill ?? ''}`;
        await this._external?.require('skill.execute', resource, metadata, 'SKILL_FORBIDDEN');
        const roles = metadata?.origin?.roles ?? [];
        if (!(await this._authz.isSkillAllowed(resource, roles, metadata))) {
            this._denied(resource, action, roles);
            throw new ForbiddenError(action === 'delegateTask'
                ? `Roles "${roles}" are not allowed to delegate to skill "${resource}"`
                : `Roles "${roles}" are not allowed to execute skill "${skill ?? ''}" of agent "${agentName}"`, 'SKILL_FORBIDDEN');
        }
    }

    _denied(resource, action, roles) {
        try { this._telemetry?.recordMetric('auth.denied', 1, { resource, action, role: [].concat(roles).join(',') }); } catch { /* never breaks */ }
    }
}

module.exports = { AccessPolicy, PREAUTHORIZED };
