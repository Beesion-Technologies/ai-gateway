// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const LikeMatcher = require('../../helper/LikeMatcher.js');
const ForbiddenError = require('../../helper/ForbiddenError.js');

/**
 * CredentialScope — what a managed account API key may use, carried as
 * metadata.origin.scopes = { models?, routes?, tools?, roles? } (absent list = no restriction; `roles`
 * already applied to origin.roles by AccountService.resolveUserByApiKey).
 * Patterns: exact names, '*' (anything), or a wildcard at the start/end ('claude-*', '%-mini').
 * Out of scope → 403 CREDENTIAL_SCOPE_DENIED.
 */
function matches(patterns, value) {
    return patterns.some(p => p === '*' || LikeMatcher.toPredicate(p.replace(/^\*/, '%').replace(/\*$/, '%'))(value));
}

const CredentialScope = {
    /** @returns {boolean} whether `value` is allowed for `kind` (models | routes | tools). */
    allows(scopes, kind, value) {
        const list = scopes?.[kind];
        return !Array.isArray(list) || matches(list, String(value ?? ''));
    },

    /** @throws {ForbiddenError} 403 CREDENTIAL_SCOPE_DENIED */
    require(metadata, kind, value) {
        const scopes = metadata?.origin?.scopes;
        if (!CredentialScope.allows(scopes, kind, value)) {
            throw new ForbiddenError(`this API key may not use ${kind.replace(/s$/, '')} "${value}"`, 'CREDENTIAL_SCOPE_DENIED');
        }
    },
};

/**
 * Pipeline stage (first one): the model as the caller asked for it (a virtual model's
 * name, before routing) and the route (llm.call, openai.embeddings, a2a.turn…).
 */
class CredentialScopeStage {
    constructor() { this.name = 'credentialScope'; }

    before(ctx) {
        const scopes = ctx.metadata?.origin?.scopes;
        if (!scopes) return;
        CredentialScope.require(ctx.metadata, 'routes', ctx.route);
        CredentialScope.require(ctx.metadata, 'models', ctx.requestedModel ?? ctx.request?.llm?.model);
    }
}

module.exports = { CredentialScope, CredentialScopeStage };
