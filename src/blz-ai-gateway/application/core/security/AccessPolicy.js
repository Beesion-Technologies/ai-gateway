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
 * With `strictApiKeys` (security.strictApiKeys), calls made with a personal API key are also limited by role in
 * models (ModelAccessStage), resources and prompts, which otherwise are open.
 * Deny by default: no roles, or roles without a grant → 403 TOOL_FORBIDDEN / SKILL_FORBIDDEN.
 */
class AccessPolicy {

    /**
     * @param {object} deps
     * @param {object} deps.authorizationService - AuthorizationService (isToolAllowed / isSkillAllowed)
     * @param {object} [deps.externalAuthorization] - ExternalAuthorization (auth.adapter)
     * @param {object} [deps.telemetry]
     * @param {boolean} [deps.strictApiKeys=false]
     */
    constructor({ authorizationService, externalAuthorization = null, telemetry = null, strictApiKeys = false }) {
        if (!authorizationService) throw new Error('[AccessPolicy] authorizationService is required');
        this._authz = authorizationService;
        this._external = externalAuthorization;
        this._telemetry = telemetry;
        this._strictApiKeys = strictApiKeys;
    }

    /** `security.strictApiKeys` of a configuration. A typo must not leave it silently off. */
    static strictApiKeys(config) {
        const value = config?.security?.strictApiKeys ?? false;
        if (![true, false, 'true', 'false'].includes(value)) throw new Error(`security.strictApiKeys must be true or false, not "${value}"`);
        return String(value) === 'true';
    }

    /** Whether everything this caller uses must be granted: it came with a personal API key and those are strict. */
    isStrict(metadata) {
        return this._strictApiKeys && Boolean(metadata?.origin?.credentialId);
    }

    /** See AuthorizationService.setConnectionLookup. */
    setConnectionLookup(lookup) { this._authz.setConnectionLookup?.(lookup); }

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
        const scopes = metadata?.origin?.scopes;
        return this.filterGranted('tools', tools.filter(t => CredentialScope.allows(scopes, 'tools', t.name)), metadata);
    }

    /**
     * The items the caller's roles grant, by themselves or with their connection.
     *
     * @param {'tools'|'resources'|'prompts'} kind
     * @param {{ name: string, uri?: string, annotations?: { connection?: string } }[]} items - Resources go by their `uri`.
     */
    async filterGranted(kind, items, metadata = {}) {
        const grants = await this._authz.resolveGrants(metadata?.origin?.roles ?? []);
        return items.filter(item => {
            const connection = item.annotations?.connection;
            return this._authz.matchesGrant(kind === 'resources' ? item.uri : item.name, grants[kind])
                || Boolean(connection && this._authz.matchesGrant(connection, grants.connections ?? []));
        });
    }

    /** The connections (names and patterns) granted to the caller. */
    async grantedConnections(metadata = {}) {
        return [...(await this._authz.resolveGrants(metadata?.origin?.roles ?? [])).connections ?? []];
    }

    matchesGrant(name, granted) { return this._authz.matchesGrant(name, granted); }

    /** Only for strict callers (isStrict). @throws {ForbiddenError} 403 RESOURCE_FORBIDDEN */
    async requireResource(uri, metadata = {}) { return this._requireGranted('resources', uri, metadata, 'read resource', 'RESOURCE_FORBIDDEN'); }

    /** Only for strict callers (isStrict). @throws {ForbiddenError} 403 PROMPT_FORBIDDEN */
    async requirePrompt(name, metadata = {}) { return this._requireGranted('prompts', name, metadata, 'get prompt', 'PROMPT_FORBIDDEN'); }

    /** @private */
    async _requireGranted(kind, name, metadata, action, code) {
        if (!this.isStrict(metadata)) return;
        const roles = metadata.origin.roles ?? [];
        if (await this._authz.isGranted(kind, name, roles)) return;
        this._denied(name, action, roles);
        throw new ForbiddenError(`Roles "${roles}" are not allowed to ${action} "${name}"`, code);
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
