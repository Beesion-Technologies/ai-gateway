// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');

const SAFE_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

/**
 * UsageTags — attribution a caller may put on an LLM call, recorded on its usage record, with no
 * other effect on the call:
 *
 *   session:  { sessionId, parentSessionId? }   (or the X-Session-Id / X-Parent-Session-Id headers when
 *                                                conversation memory is not configured)
 *     → usage record sessionId / parentSessionId: cost and usage per conversation (`/usage/summary?
 *       groupBy=sessionId`) without server-side memory. The `memory` extension sets them as well.
 *   internal: true
 *     → usage record internal: true — a call the platform makes for itself (e.g. an evaluation of a
 *       conversation in the console) that dashboards leave out (`/usage/*?internal=false`).
 *       Honoured only for callers with one of `security.internalUsageRoles` (none by default): it
 *       hides spending, so a client can't declare it for itself. From anyone else it is ignored.
 *
 * Both fields are removed from the request before any stage or provider sees it.
 */
module.exports = {

    SAFE_ID,

    /**
     * @param {object} request
     * @param {object} metadata
     * @param {object} [opts]
     * @param {string[]} [opts.internalRoles=[]]
     * @returns {{ request: object, sessionId: string|null, parentSessionId: string|null, internal: boolean }}
     * @throws {GatewayError} 400 INVALID_SESSION
     */
    apply(request, metadata, { internalRoles = [] } = {}) {
        if (!request || typeof request !== 'object' || (request.session === undefined && request.internal === undefined)) {
            return { request, sessionId: null, parentSessionId: null, internal: false };
        }
        const { session, internal, ...rest } = request;
        let sessionId = null;
        let parentSessionId = null;
        if (session !== undefined && session !== null) {
            if (typeof session !== 'object') throw new GatewayError(400, 'INVALID_SESSION', 'session must be an object { sessionId, parentSessionId? }');
            ({ sessionId = null, parentSessionId = null } = session);
            if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) throw new GatewayError(400, 'INVALID_SESSION', 'session.sessionId must match [A-Za-z0-9._:@-]{1,128}');
            if (parentSessionId !== null && (typeof parentSessionId !== 'string' || !SAFE_ID.test(parentSessionId))) throw new GatewayError(400, 'INVALID_SESSION', 'session.parentSessionId must match [A-Za-z0-9._:@-]{1,128}');
        }
        const roles = metadata?.origin?.roles ?? [];
        const allowed = internal === true && Array.isArray(internalRoles) && internalRoles.some(r => roles.includes(r));
        return { request: rest, sessionId, parentSessionId, internal: allowed };
    },
};
