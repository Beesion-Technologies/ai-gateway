// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * CallerCredentials — carries the caller's raw inbound credential (today: the
 * OAuth2/OIDC bearer token) alongside the request metadata, so an MCP
 * connection configured with `propagateAuth: true` can forward it to the MCP
 * server (and the MCP REST Server on to the backend REST API).
 *
 * The credential is attached as a NON-ENUMERABLE property, on purpose:
 *   - JSON.stringify / object spread / Object.keys never see it, so it can't
 *     leak into traces (`mcp_call` stores the whole metadata), logs, telemetry
 *     spans or anything persisted.
 *   - A spread copy (`{ ...metadata }`) drops it — so it only travels along a
 *     path that hands the very same metadata object down (the direct
 *     `POST /mcp/tools/{toolName}/call` → AiGateway.mcpCallTool →
 *     McpGateway.callTool path), never through the agent/Orchestrator path,
 *     where the inbound bearer would belong to a service, not the end user.
 */
const KEY = Symbol.for('blz.ai.callerCredentials');

/**
 * Extracts a bearer token from raw HTTP headers (`Authorization: Bearer xxx`).
 *
 * @param {object} [headers={}]
 * @returns {string|null}
 */
function bearerFromHeaders(headers = {}) {
    const raw = headers?.authorization ?? headers?.Authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
    return match ? match[1].trim() : null;
}

/**
 * Attaches credentials to a metadata object (mutates and returns it).
 *
 * @param {object} metadata
 * @param {{ bearer?: string|null }} credentials
 * @returns {object} the same metadata object
 */
function attach(metadata, { bearer = null } = {}) {
    if (!metadata || typeof metadata !== 'object' || !bearer) return metadata;
    Object.defineProperty(metadata, KEY, {
        value: Object.freeze({ bearer }),
        enumerable: false,
        writable: false,
        configurable: false
    });
    return metadata;
}

/**
 * @param {object} metadata
 * @returns {string|null} the caller's bearer token, if one was attached
 */
function getBearer(metadata) {
    return metadata?.[KEY]?.bearer ?? null;
}

/**
 * Copies the credentials of `source` onto `target` (mutates and returns
 * `target`). Needed wherever metadata is re-built with a spread
 * (`{ ...metadata, traceparent }`), which drops non-enumerable properties.
 *
 * @param {object} source
 * @param {object} target
 * @returns {object} target
 */
function copy(source, target) {
    const bearer = getBearer(source);
    return bearer ? attach(target, { bearer }) : target;
}

/**
 * Reserved key of the envelope that carries the caller's credentials across
 * process boundaries (Gateway → AgentServer inside the A2A task payload,
 * AgentServer → Gateway inside the `rolesOverride` RPC envelope). The
 * receiving side strips it and keeps it in memory only — never persisted.
 */
const ENVELOPE_KEY = '__callerAuth';

module.exports = { attach, getBearer, copy, bearerFromHeaders, ENVELOPE_KEY };
