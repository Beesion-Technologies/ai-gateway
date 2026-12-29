// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const UpstreamError = require('../../helper/UpstreamError.js');
const ConfigurationRef = require('../../helper/secureData/ConfigurationRef.js');

/**
 * ToolTransformationView — applies a Tenant's tool transformation
 * where tools are listed and called: the facade (mcpListTools / mcpSearchTools / mcpGetTool /
 * mcpCallTool / a2aGetTool) and Orchestrator.callTool (agent tasks).
 *
 * McpGateway keeps working with original names only — RBAC, toolLimits, toolPolicies, the tool
 * cache, the registry and traces all know the originals. This class only translates on the way
 * in (visible name → original name, LLM args → original args) and on the way out (result and
 * error mappings).
 *
 * Which version applies:
 *   - `metadata.toolTransformation` present (a task's pinned version): that one — `null`
 *     pins "no transformation". Set by Orchestrator.sendTask when a task starts and carried in
 *     the task's (and its sub-tasks') metadata. Only trusted callers can set it
 *     (IdentityResolver honors it from a trusted service's rolesOverride, like roles).
 *   - otherwise: the caller's Tenant assignment (ToolTransformationService.resolve), or none.
 */
class ToolTransformationView {

    /**
     * @param {object}   opts
     * @param {import('./ToolTransformationService.js')} opts.service
     * @param {(name: string) => Promise<object|null>} opts.getTool - The ORIGINAL registered tool.
     */
    constructor({ service, getTool }) {
        this._service = service;
        this._getTool = getTool;
        this._staleSeen = new Set();
    }

    /** Whether metadata pins a version (even "none"). */
    static isPinned(metadata) {
        return metadata != null && metadata.toolTransformation !== undefined;
    }

    /**
     * The version a task starting now pins: the one already pinned in its metadata (a trusted
     * relay), else the caller's Tenant assignment. `"name@1.2.0"` or null.
     */
    async pinFor(metadata = {}) {
        if (ToolTransformationView.isPinned(metadata)) return ToolTransformationView._format(metadata.toolTransformation);
        const ref = await this._service.refFor(metadata);
        return ref ? ConfigurationRef.format(ref) : null;
    }

    /** @returns {Promise<import('./ToolTransformationRuntime.js')|null>} null = no transformation. */
    async runtime(metadata = {}) {
        if (ToolTransformationView.isPinned(metadata)) {
            return metadata.toolTransformation ? this._service.runtimeFor(metadata.toolTransformation) : null;
        }
        return this._service.resolve(metadata);
    }

    // ─── Listing ──────────────────────────────────────────────────────────────

    /** A page of tools as the caller sees it: transformed, hidden ones left out. */
    async page(result, metadata, key = 'tools') {
        const runtime = await this.runtime(metadata);
        if (!runtime || !Array.isArray(result?.[key])) return result;
        const tools = runtime.transformTools(result[key]);
        const out = { ...result, [key]: tools };
        // Hidden tools of this page leave the total too (filters still apply to original names).
        if (Number.isInteger(result.total)) out.total = Math.max(0, result.total - (result[key].length - tools.length));
        return out;
    }

    /** A tool by the name the caller sees, transformed; null when unknown, hidden or renamed away. */
    async getVisible(name, metadata) {
        const runtime = await this.runtime(metadata);
        if (!runtime) return this._getTool(name);
        const original = runtime.resolveCall(name);
        if (!original) return null;
        const tool = await this._getTool(original);
        return tool ? runtime.transformTool(tool) : null;
    }

    /** A tool by its REGISTERED name (what agent configs list), as the caller sees it; null when hidden. */
    async getByOriginal(name, metadata) {
        const tool = await this._getTool(name);
        if (!tool) return null;
        const runtime = await this.runtime(metadata);
        return runtime ? runtime.transformTool(tool) : tool;
    }

    // ─── Calling ──────────────────────────────────────────────────────────────

    /**
     * Translates a call: visible name → original, LLM args → original args (validated against
     * the transformed schema). With no runtime the call goes through untouched.
     *
     * @returns {Promise<{ originalName, originalArgs, runtime, transformation: object|null, staleFirstSeen: boolean }>}
     * @throws 404 TOOL_NOT_FOUND — a name the Tenant can't see (hidden, or an original renamed away);
     *         400 INVALID_TOOL_ARGUMENTS / TOOL_TRANSFORMATION_FAILED.
     */
    async prepare(runtime, name, args = {}) {
        if (!runtime) return { originalName: name, originalArgs: args, runtime: null, transformation: null, staleFirstSeen: false };
        const originalName = runtime.resolveCall(name);
        if (!originalName) throw new GatewayError(404, 'TOOL_NOT_FOUND', `Tool "${name}" not found`);
        if (!runtime.has(originalName)) return { originalName, originalArgs: args, runtime, transformation: null, staleFirstSeen: false };

        const tool = await this._getTool(originalName);
        if (!tool) throw new GatewayError(404, 'TOOL_NOT_FOUND', `Tool "${name}" not found`);
        const transformation = {
            ...(runtime.ref ? { configuration: runtime.ref.configuration, version: runtime.ref.version } : {}),
            exposedAs: name,
        };
        let staleFirstSeen = false;
        if (runtime.transformTool(tool)?.annotations?.transformation?.stale) {
            transformation.stale = true;
            const key = `${runtime.ref ? ConfigurationRef.format(runtime.ref) : '-'}#${originalName}`;
            if (!this._staleSeen.has(key)) { this._staleSeen.add(key); staleFirstSeen = true; }
        }
        const originalArgs = await runtime.mapArgs(tool, args);
        return { originalName, originalArgs, runtime, transformation, staleFirstSeen };
    }

    /**
     * The result the caller gets: responseMapping on a success, errorMapping (`default`) on an
     * error result without upstream status.
     */
    async result(call, result) {
        if (!call?.transformation) return result;
        if (result?.isError) {
            if (result.upstream) return (await this._mapUpstream(call, result.upstream, result.content)) ?? result;
            return (await call.runtime.mapError(call.originalName, { status: null, data: valueOfContent(result.content) })) ?? result;
        }
        return call.runtime.mapResult(call.originalName, result);
    }

    /**
     * An error thrown by the original tool: an UpstreamError with an errorMapping for its status
     * (or `default`) becomes a normal result; anything else → null (rethrow it as it is).
     * The mapped result keeps `upstream`, so an agent still stops on its abort statuses
     * (BEE_AI_ABORT_ON_UPSTREAM_STATUS) exactly as without the transformation.
     */
    async error(call, err) {
        if (!call?.transformation || !(err instanceof UpstreamError)) return null;
        return this._mapUpstream(call, err.upstream, err.content);
    }

    async _mapUpstream(call, upstream, content) {
        const mapped = await call.runtime.mapError(call.originalName, { status: upstream?.status ?? null, data: valueOfContent(content) });
        return mapped ? { ...mapped, upstream } : null;
    }

    static _format(ref) {
        if (!ref) return null;
        return typeof ref === 'string' ? ref : ConfigurationRef.format(ref);
    }
}

/** What a JSONata errorMapping sees for an error result: its text parsed as JSON when it is JSON. */
function valueOfContent(content) {
    if (!Array.isArray(content)) return content ?? null;
    const text = content.filter(c => c?.type === 'text').map(c => c.text).join('');
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
}

module.exports = ToolTransformationView;
