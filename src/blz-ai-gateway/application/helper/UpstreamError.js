// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * UpstreamError — an HTTP error returned by something behind the gateway (the
 * MCP server itself, or the backend REST API an MCP REST Server called), kept
 * with its original status so the gateway's own consumer receives the same
 * status — e.g. a 401 from an expired, propagated bearer token (see
 * CallerCredentials / `propagateAuth`) reaches the client as 401, which can
 * then refresh its token and call again.
 *
 * `upstream` shape (also what MCP REST Server puts in a tool result's
 * `_meta.upstream`, and what an agent task's `status.error` carries):
 *   {
 *     status:          number   — HTTP status from upstream
 *     source:          string   — 'backend' (the REST API) | 'mcp-rest-server' |
 *                                 'mcp-server' (the MCP transport itself)
 *     tool:            string   — tool name as called on the gateway
 *     wwwAuthenticate: string?  — upstream `WWW-Authenticate` (401), passed on as-is
 *   }
 *
 * Honored by AiGatewayHttpAdapter._handle (`httpStatus`, `toResponseBody()`,
 * `headers`), same contract as SecurityPolicyViolationError.
 */
class UpstreamError extends Error {

    /**
     * @param {object} upstream - see class doc
     * @param {object} [opts]
     * @param {string} [opts.message]
     * @param {Array}  [opts.content] - MCP content of the error result, if any
     * @param {number} [opts.httpStatus] - Status for the gateway's consumer when it
     *   must differ from upstream's (e.g. 502 when the MCP server rejected the
     *   gateway's own credential, not the caller's token).
     */
    constructor(upstream, { message, content, httpStatus } = {}) {
        const status = Number(upstream?.status);
        super(message || `Upstream ${upstream?.source || 'service'} returned HTTP ${status}${upstream?.tool ? ` for tool "${upstream.tool}"` : ''}`);
        this.name = 'UpstreamError';
        this.upstream = { ...upstream, status };
        this.httpStatus = UpstreamError.isHttpStatus(httpStatus) ? httpStatus : (UpstreamError.isHttpStatus(status) ? status : 502);
        this.code = this.httpStatus === 502 && status !== 502 ? 'UPSTREAM_ERROR' : UpstreamError.codeFor(status);
        this.content = content ?? [{ type: 'text', text: `Error: ${this.message}` }];
    }

    /** Response headers to pass on to the gateway's consumer. */
    get headers() {
        return this.upstream.wwwAuthenticate ? { 'WWW-Authenticate': this.upstream.wwwAuthenticate } : {};
    }

    toResponseBody() {
        return { error: this.message, code: this.code, isError: true, content: this.content, upstream: this.upstream };
    }

    /** MCP tool result shape — what an agent's LLM loop receives instead of a throw. */
    toToolResult() {
        return { content: this.content, isError: true, upstream: this.upstream };
    }

    /**
     * Spec-compliant MCP `tools/call` result — for every place the gateway itself
     * answers as an MCP server (AiGatewayMcpWrapper, the websocket-reverse relay).
     * MCP reports a tool's execution error as a result with `isError: true`, never
     * as a JSON-RPC error; the status rides in `_meta.upstream`, the same slot
     * blz-mcp-restserver uses, so a gateway on the other side rebuilds the same
     * UpstreamError (McpGateway.callTool).
     */
    toMcpResult() {
        return { content: this.content, isError: true, _meta: { upstream: this.upstream } };
    }

    /**
     * Rebuilds an UpstreamError from the body a gateway answered with
     * (`toResponseBody()`) — for the HTTP clients of the gateway.
     *
     * @param {object} body       - `{ error, code, content, upstream }`
     * @param {number} httpStatus - status of that response
     * @returns {UpstreamError|null} null if the body carries no `upstream`
     */
    static fromResponseBody(body, httpStatus) {
        if (!body?.upstream) return null;
        return new UpstreamError(body.upstream, { message: body.error, content: body.content, httpStatus });
    }

    static isHttpStatus(status) {
        return Number.isInteger(status) && status >= 400 && status <= 599;
    }

    static codeFor(status) {
        if (status === 401) return 'UPSTREAM_UNAUTHORIZED';
        if (status === 403) return 'UPSTREAM_FORBIDDEN';
        return 'UPSTREAM_ERROR';
    }
}

module.exports = UpstreamError;
