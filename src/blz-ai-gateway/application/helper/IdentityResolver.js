// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const CallerCredentials = require('./CallerCredentials.js');

/**
 * IdentityResolver — builds the `metadata` object forwarded to every
 * AiGateway method.
 *
 * Replaces the `_metadata()`/`_extractMetadata()`/`_extractRoles()` logic
 * that was previously duplicated across AiGatewayHttpAdapter,
 * AiGatewayHttpSseAdapter and AiGatewayWebSocketAdapter.
 *
 * Shape produced:
 *   {
 *     origin:     { sessionId, username, roles } — whoever originated the call chain.
 *     connection: { sessionId, username, roles } | null — the connection's own JWT
 *                                                  identity, populated only when a
 *                                                  trusted-service override was applied
 *                                                  (see resolve() below); null otherwise,
 *                                                  since connection === origin.
 *     host:       { protocol, remoteIp, remotePort, podId } | null — network origin
 *                                                  of THIS hop's transport connection, audit-only
 *                                                  (never used for authorization). Always
 *                                                  a sibling of `connection`, not nested
 *                                                  inside it — `connection` is null in the
 *                                                  common 1:1 case, but the transport still
 *                                                  has a remote peer worth recording. `null`
 *                                                  when the transport has no such concept
 *                                                  (e.g. AiGatewayStdioAdapter).
 *     hopCount:   0                              — reserved for A2A loop control.
 *     taskId:     null                           - reserved for server-side origin revalidation.
 *   }
 *
 * `resolve()` never trusts a client-declared username/roles for the identity
 * fields — those always come from the authenticated principal — UNLESS the
 * connection is a registered service (e.g. an AgentServer connection), in
 * which case it may declare `rolesOverride` to run the authorization check
 * against the roles of the task it is currently relaying, instead of its own
 * service roles. This is the "trust registered agentServer connections"
 * decision — no per-request
 * verification beyond "is this connection's own username a registered
 * service" (there is no per-task revalidation yet).
 */
module.exports = class IdentityResolver {

    /**
     * @param {object}   [opts]
     * @param {object}   [opts.principal={}]              - Authenticated JWT principal (from AuthenticationService).
     * @param {string}   [opts.sessionId=null]             - Session id of the current transport connection, if any.
     * @param {object}   [opts.rolesOverride=null]          - { roles, username } declared by the connection for
     *                                                        this call. Only honored when the connection's own
     *                                                        username is in `trustedServiceUsernames`.
     * @param {string[]} [opts.trustedServiceUsernames=[]]  - Usernames of registered service connections (e.g.
     *                                                        Object.keys(config.agentServers)) allowed to declare
     *                                                        rolesOverride.
     * @param {object}   [opts.hostInfo=null]              - { remoteIp, remotePort, podId } of the current
     *                                                        transport connection, if the adapter can determine
     *                                                        it — see class docstring's `host` field.
     * @param {string}   [opts.transportBearer=null]       - Bearer token the transport authenticated this call
     *                                                        with (`Authorization: Bearer …`). Attached
     *                                                        non-enumerable (CallerCredentials) as the caller's
     *                                                        own credential — but only when the call is NOT
     *                                                        delegated: on a trusted-service call it is the
     *                                                        service's token, not the end user's, so there only
     *                                                        the bearer forwarded in rolesOverride counts.
     * @returns {object} metadata — see class docstring for shape.
     */
    resolve({ principal = {}, sessionId = null, rolesOverride = null, trustedServiceUsernames = [], hostInfo = null, transportBearer = null } = {}) {
        const connectionUsername = principal.preferred_username ?? principal.username ?? principal.sub ?? null;
        const connectionRoles = this._extractRoles(principal);

        const isTrustedService = rolesOverride && connectionUsername && trustedServiceUsernames.includes(connectionUsername);
        // Not a privilege — unlike roles/username, a wrong/forged traceparent only
        // pollutes tracing data, it can't affect auth, so it's honored regardless
        // of whether the connection is a trusted service.
        const traceparent = rolesOverride?.traceparent ?? null;

        if (isTrustedService) {
            // The end user's bearer, forwarded by a trusted service (agent server)
            // acting on that user's behalf — honored only here, exactly like
            // rolesOverride itself, never from an untrusted connection. Attached
            // non-enumerable (see CallerCredentials) so it never reaches traces.
            const forwardedBearer = rolesOverride?.[CallerCredentials.ENVELOPE_KEY]?.bearer ?? null;
            return CallerCredentials.attach({
                origin: {
                    sessionId: rolesOverride.sessionId ?? sessionId,
                    username: rolesOverride.username ?? connectionUsername,
                    roles: rolesOverride.roles ?? []
                },
                connection: { sessionId, username: connectionUsername, roles: connectionRoles },
                host: hostInfo,
                hopCount: 0,
                taskId: null,
                traceparent,
                // The tool transformation version the relayed task is pinned to (null = none).
                // Like roles, only a trusted service sets it.
                ...(rolesOverride.toolTransformation !== undefined ? { toolTransformation: rolesOverride.toolTransformation } : {})
            }, { bearer: forwardedBearer });
        }

        // credentialId (account-apikey): which key authenticated the caller — added only when
        // present, so the origin shape of every other authentication stays unchanged.
        const origin = { sessionId, username: connectionUsername, roles: connectionRoles };
        if (typeof principal.credentialId === 'string') origin.credentialId = principal.credentialId;
        // scopes (managed account API keys): what this credential may use — models, routes, tools.
        if (principal.scopes && typeof principal.scopes === 'object') origin.scopes = principal.scopes;
        // The key has only some of its user's roles (origin.roles already carries just those).
        if (principal.rolesLimited === true) origin.rolesLimited = true;
        return CallerCredentials.attach({
            origin,
            connection: null,
            host: hostInfo,
            hopCount: 0,
            taskId: null,
            traceparent
        }, { bearer: transportBearer });
    }

    /**
     * Extracts business roles from the JWT principal — filters out
     * Keycloak internal roles (offline_access, uma_authorization, default-roles-*).
     *
     * @param {object} principal
     * @returns {string[]}
     */
    _extractRoles(principal) {
        const all = principal?.realm_access?.roles ?? [];
        return all.filter(r =>
            r !== 'offline_access' &&
            r !== 'uma_authorization' &&
            !r.startsWith('default-roles-')
        );
    }
};
