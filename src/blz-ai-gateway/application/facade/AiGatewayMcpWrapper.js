// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const UpstreamError = require('../helper/UpstreamError.js');
const IdentityResolver = require('../helper/IdentityResolver.js');
const CallerCredentials = require('../helper/CallerCredentials.js');

/**
 * AiGatewayMcpWrapper — exposes AiGateway as an MCP server.
 *
 * Implements the full MCP server protocol so McpServerHttpSseAdapter,
 * McpServerWebSocketAdapter and McpServerStdioAdapter can mount directly
 * on top of AiGateway without any changes to those adapters.
 *
 * All cursor-based pagination (MCP spec) is bridged to the offset-based
 * search methods of AiGateway internally.
 *
 * Every method takes the caller as its last argument: `{ principal, headers }`, what the
 * transport authenticated. It becomes the metadata of the AiGateway call (IdentityResolver, like
 * the gateway's other transports), so role grants, API key scopes, Tenant domains, limits and
 * audit apply to that user. Without a principal (stdio, open transport) the metadata passed at
 * construction time is used.
 *
 * Usage:
 *   const facade = new AiGatewayMcpWrapper(aiGateway, { metadata: { username: 'system', roles: ['admin'] } });
 *   new McpServerHttpSseAdapter({ mcpServer: facade, port: 5011 });
 *   new McpServerWebSocketAdapter({ mcpServer: facade, port: 5012 });
 *   new McpServerStdioAdapter({ mcpServer: facade });
 */
module.exports = class AiGatewayMcpWrapper {

    /**
     * @param {object} aiGateway          - AiGateway instance.
     * @param {object} [opts]
     * @param {number} [opts.pageSize=50] - Items per page for cursor bridge.
     * @param {object} [opts.metadata={}] - Identity metadata of the calls that carry no authenticated principal.
     * @param {object} [opts.authenticationService] - Gates the mcpSse/mcpWebSocket transports
     *   this wrapper is mounted on (McpServerHttp(Sse)/WebSocketAdapter delegate to
     *   `this.authenticate()`). Omit for open access.
     */
    constructor(aiGateway, { pageSize = 50, metadata = {}, authenticationService = null } = {}) {
        this._ai       = aiGateway;
        this._pageSize = pageSize;
        this._metadata = metadata;
        this._authenticationService = authenticationService;
        this._identityResolver = new IdentityResolver();
    }

    /** The metadata of a call: the authenticated caller's identity, or the fixed one without a principal. */
    _metadataFor({ principal, headers } = {}) {
        if (!principal) return this._metadata;
        return this._identityResolver.resolve({ principal, transportBearer: CallerCredentials.bearerFromHeaders(headers) });
    }

    /**
     * Delegates authentication to the configured AuthenticationService.
     * Returns { valid: true } (open access) if none is configured.
     *
     * @param {object} headers - Raw HTTP headers from the incoming request.
     * @returns {Promise<{ valid: boolean, principal?: object, reason?: string }>}
     */
    async authenticate(headers) {
        if (!this._authenticationService) return { valid: true };
        return this._authenticationService.authenticate(headers);
    }

    // ─── MCP Server protocol ──────────────────────────────────────────────────

    /**
     * Lists the tools the caller may call (role grants and API key scopes); without an
     * authenticated caller, all the registered ones. In pages of `pageSize`: ask again with
     * `nextCursor` until it is missing.
     *
     * @param {object} [params={}]
     * @param {string} [params.cursor]
     * @returns {Promise<{ tools: object[], nextCursor?: string }>}
     */
    async listTools(params = {}, caller = {}) {
        const metadata = this._metadataFor(caller);
        if (caller?.principal) {
            const after = params?.cursor ? Buffer.from(params.cursor, 'base64url').toString('utf8') : null;
            const { tools, next } = await this._ai.mcpSearchCallableTools({ limit: this._pageSize, after }, metadata);
            return { tools, ...(next ? { nextCursor: Buffer.from(next, 'utf8').toString('base64url') } : {}) };
        }
        const { offset, limit } = this._decodeCursor(params?.cursor);
        const { tools, total } = await this._ai.mcpSearchTools({ limit, offset }, metadata);
        return { tools, ...this._nextCursor(offset, limit, total) };
    }

    /**
     * Calls a tool by name.
     *
     * @param {object} params
     * @param {string} params.name
     * @param {object} [params.arguments={}]
     * @returns {Promise<{ content: any, isError: boolean }>}
     */
    async callTool(params, caller = {}) {
        try {
            return await this._ai.mcpCallTool(params.name, params.arguments || {}, this._metadataFor(caller));
        } catch (err) {
            // An upstream HTTP error is the tool's execution error: MCP wants it as
            // an `isError` result (status in `_meta.upstream`), not a JSON-RPC error.
            if (err instanceof UpstreamError) return err.toMcpResult();
            throw err;
        }
    }

    /**
     * Lists all registered resources across all connections.
     *
     * @param {object} [params={}]
     * @param {string} [params.cursor]
     * @returns {Promise<{ resources: object[], nextCursor?: string }>}
     */
    async listResources(params = {}, caller = {}) {
        const { offset, limit }    = this._decodeCursor(params?.cursor);
        const { resources, total } = await this._ai.mcpSearchResources({ limit, offset }, this._metadataFor(caller));
        return { resources, ...this._nextCursor(offset, limit, total) };
    }

    /**
     * Reads a resource by URI.
     *
     * @param {object} params
     * @param {string} params.uri
     */
    async readResource(params, caller = {}) {
        return this._ai.mcpReadResource(params.uri, this._metadataFor(caller));
    }

    /**
     * Lists resource templates.
     * AiGateway does not support resource templates — returns empty list.
     */
    async listResourceTemplates(_params = {}) {
        return { resourceTemplates: [] };
    }

    /**
     * Subscribe to resource changes.
     * No-op — AiGateway does not push resource change notifications.
     */
    async subscribeResource(_params = {}) {
        return {};
    }

    /**
     * Unsubscribe from resource changes. No-op.
     */
    async unsubscribeResource(_params = {}) {
        return {};
    }

    /**
     * Lists all registered prompts across all connections.
     *
     * @param {object} [params={}]
     * @param {string} [params.cursor]
     * @returns {Promise<{ prompts: object[], nextCursor?: string }>}
     */
    async listPrompts(params = {}, caller = {}) {
        const { offset, limit }  = this._decodeCursor(params?.cursor);
        const { prompts, total } = await this._ai.mcpSearchPrompts({ limit, offset }, this._metadataFor(caller));
        return { prompts, ...this._nextCursor(offset, limit, total) };
    }

    /**
     * Returns a rendered prompt by name.
     *
     * @param {object} params
     * @param {string} params.name
     * @param {object} [params.arguments={}]
     */
    async getPrompt(params, caller = {}) {
        return this._ai.mcpGetPrompt(params.name, params.arguments || {}, this._metadataFor(caller));
    }

    /**
     * Autocompletion — not implemented.
     */
    async complete(_params = {}) {
        return { completion: { values: [], total: 0, hasMore: false } };
    }

    /**
     * Logging level — no-op.
     */
    async setLoggingLevel(_params = {}) {
        return {};
    }

    /**
     * Returns server status/capabilities summary.
     *
     * @returns {Promise<object>}
     */
    async getStatus() {
        const [toolsResult, resourcesResult, promptsResult] = await Promise.allSettled([
            this._ai.mcpSearchTools({ limit: 1, offset: 0 }, this._metadata),
            this._ai.mcpSearchResources({ limit: 1, offset: 0 }, this._metadata),
            this._ai.mcpSearchPrompts({ limit: 1, offset: 0 }, this._metadata),
        ]);
        return {
            name:      'ai-gateway',
            status:    'ok',
            tools:     toolsResult.status     === 'fulfilled' ? toolsResult.value.total     : 0,
            resources: resourcesResult.status === 'fulfilled' ? resourcesResult.value.total : 0,
            prompts:   promptsResult.status   === 'fulfilled' ? promptsResult.value.total   : 0,
        };
    }

    // ─── Cursor bridge ────────────────────────────────────────────────────────

    /**
     * Decodes an opaque MCP cursor to { offset, limit }.
     * Returns { offset: 0, limit: pageSize } when cursor is null/undefined.
     */
    _decodeCursor(cursor) {
        const limit = this._pageSize;
        if (!cursor) return { offset: 0, limit };
        try {
            const offset = parseInt(Buffer.from(cursor, 'base64url').toString('utf8'), 10);
            return { offset: isNaN(offset) ? 0 : offset, limit };
        } catch {
            return { offset: 0, limit };
        }
    }

    /** The cursor of the next page, left out on the last one: MCP clients reject a null `nextCursor`. */
    _nextCursor(offset, limit, total) {
        const nextCursor = this._encodeCursor(offset, limit, total);
        return nextCursor ? { nextCursor } : {};
    }

    /**
     * Encodes the next page offset as an opaque cursor.
     * Returns null when there are no more pages.
     */
    _encodeCursor(offset, limit, total) {
        const nextOffset = offset + limit;
        if (nextOffset >= total) return null;
        return Buffer.from(String(nextOffset), 'utf8').toString('base64url');
    }
};