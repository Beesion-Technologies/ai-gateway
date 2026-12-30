// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ForbiddenError = require('../../helper/ForbiddenError.js');

/**
 * ExternalAuthorization — the pluggable `auth.adapter` (yaml-rbac, jwt-oidc, opa, composites),
 * consulted IN ADDITION to AuthorizationService (both must allow) only with `auth.enforce: true`
 * (decision D8). Actions: llm.call (resource = the requested model), tool.call, skill.execute.
 * The adapter contract says isAllowed() never throws and fails closed.
 */
class ExternalAuthorization {
    constructor(authAdapter, { enforce = false } = {}) {
        this._adapter = enforce ? authAdapter : null;
    }

    get enabled() { return Boolean(this._adapter); }

    async require(action, resource, metadata, code) {
        if (!this._adapter) return;
        const origin = metadata?.origin ?? {};
        const identity = { sub: origin.username ?? null, roles: origin.roles ?? [], claims: {} };
        let allowed = false;
        try { allowed = await this._adapter.isAllowed({ identity, action, resource }); } catch { allowed = false; }
        if (!allowed) throw new ForbiddenError(`the authorization policy denies ${action} on "${resource}"`, code);
    }
}

/**
 * ModelAccessStage — model RBAC: the requested model must be granted to one of the
 * caller's roles (permissions `{ models: ['claude-*'] }`), once any permission grants models;
 * plus the external `auth.adapter` when enforced. 403 MODEL_NOT_ALLOWED.
 * With a strict access policy (AccessPolicy.isStrict), an API key always needs the grant.
 * Agent turns (route a2a.turn) are not checked: the agent's model is the agent's choice,
 * and the user is already authorized for the agent's skill.
 */
class ModelAccessStage {
    constructor({ authorizationService, external = null, accessPolicy = null }) {
        this._authz = authorizationService;
        this._accessPolicy = accessPolicy;
        this._external = external;
        this.name = 'modelAccess';
    }

    async before(ctx) {
        if (ctx.route === 'a2a.turn') return;
        const model = ctx.requestedModel ?? ctx.request?.llm?.model;
        const roles = ctx.metadata?.origin?.roles ?? [];
        if (this._authz && !(await this._authz.isModelAllowed(model, roles, ctx.metadata, { strict: this._accessPolicy?.isStrict(ctx.metadata) ?? false }))) {
            throw new ForbiddenError(`Roles "${roles}" are not allowed to use model "${model}"`, 'MODEL_NOT_ALLOWED');
        }
        await this._external?.require('llm.call', model, ctx.metadata, 'MODEL_NOT_ALLOWED');
    }
}

module.exports = { ModelAccessStage, ExternalAuthorization };
