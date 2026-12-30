// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const PolicyYaml = require('../helper/secureData/PolicyYaml.js');
const ToolTransformationYaml = require('../core/tools/ToolTransformationYaml.js');
const CallerCredentials = require('../helper/CallerCredentials.js');
const ForbiddenError = require('../helper/ForbiddenError.js');
const GatewayError = require('../helper/GatewayError.js');
const { CredentialScope } = require('../core/security/CredentialScope.js');
const NetworkGuard = require('../core/security/NetworkGuard.js');
const closeLog = require('../helper/Log.js').get('AiGateway');
const { grantOptions } = require('../core/security/GrantOptions');
const { accessQuery, accessPage } = require('../core/security/AccessReport');

/** `promise`, or a failure after `ms`. */
function within(promise, ms) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`not finished in ${ms} ms`)), ms); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * AiGateway — unified facade over the full AI infrastructure.
 *
 * Aggregates McpGateway, AgentGateway, AgentOrchestrator, AuthorizationService,
 * and ConversationRepository under a single interface.
 *
 * Prefixes used to distinguish subsystems:
 *   mcp*  — MCP server connections, tools, resources, prompts
 *   a2a*  — A2A agent connections, cards, skills, tasks, authorization, conversations
 *
 * Execution concerns (LLM calls, tool invocation, delegation, trace, approvals)
 * are handled by AgentOrchestrator — AiGateway only routes and coordinates.
 *
 * Method sections (in order):
 *   1. Constructor & persistence setup
 *   2. Pipeline handlers
 *   3. MCP — connections
 *   4. MCP — tools
 *   5. MCP — resources
 *   6. MCP — prompts
 *   7. MCP — search
 *   8. A2A — connections
 *   9. A2A — agent management
 *  10. A2A — search
 *  11. A2A — task lifecycle
 *  12. A2A — execution         (delegated to AgentOrchestrator)
 *  13. A2A — trace             (delegated to AgentOrchestrator)
 *  14. A2A — approval gate     (delegated to AgentOrchestrator)
 *  15. A2A — authorization
 *  16. A2A — conversations
 */
module.exports = class AiGateway {

    // ─── 1. Constructor & persistence setup ───────────────────────────────────

    /**
     * @param {object} opts
     * @param {object} opts.mcpGateway               - Manages MCP connections, tools, resources, and prompts.
     * @param {object} opts.agentGateway             - Manages A2A connections and agent cards.
     * @param {object} opts.orchestrator             - Handles LLM calls, tool invocation, delegation, tracing, and approvals.
     * @param {object} [opts.authorizationService]   - Optional. Role/permission-based access control.
     * @param {object} opts.conversationService   - Manages conversation and exchange records.
     * @param {object} opts.exchangeTraceService  - Manages the trace stored per exchange.
     * @param {object} [opts.tenantService]       - Optional. Manages Tenants and their API keys.
     * @param {object} [opts.accountService]      - Optional. Manages Accounts, their users, and API keys.
     * @param {object} [opts.tenantDomainResolver] - Optional. Resolves the caller's Tenant.domains
     *                                                for filtering MCP/Agent/Skill/LLM listings.
     * @param {object} [opts.secureDataPolicyService] - Optional. Secure Data policy in effect,
     *                                                editable at runtime (see secureData* methods).
     * @param {object} [opts.secureDataGuard]         - Optional. Used by secureDataPreview().
     */
    constructor({ mcpGateway, agentGateway, orchestrator, authorizationService, conversationService, exchangeTraceService, sessionService = null, tenantService = null, accountService = null, tenantDomainResolver = null, secureDataPolicyService = null, secureDataGuard = null, llmModelService = null, usageService = null, priceCatalog = null, limitService = null }) {
        this._mcpGateway           = mcpGateway;
        this._agentGateway         = agentGateway;
        this._orchestrator         = orchestrator;
        this._authorizationService = authorizationService;
        this._conversationService  = conversationService;
        this._exchangeTraceService = exchangeTraceService;
        this._sessionService       = sessionService;
        this._tenantService        = tenantService;
        this._accountService       = accountService;
        this._tenantDomainResolver = tenantDomainResolver;
        this._secureDataPolicyService = secureDataPolicyService;
        this._secureDataGuard = secureDataGuard;
        this._llmModelService = llmModelService;
        this._usageService = usageService;
        this._priceCatalog = priceCatalog;
        this._limitService = limitService;
    }

    /**
     * Resolves metadata.origin.username -> Tenant.domains via
     * TenantDomainResolver. Returns null (no filtering) when the resolver
     * isn't configured or the caller has no restricted domains.
     * @private
     */
    async _resolveDomains(metadata) {
        if (!this._tenantDomainResolver) return null;
        return this._tenantDomainResolver.resolveDomains(metadata?.origin?.username);
    }


    /**
     * Enables persistent storage for all subsystems via MongoDB and Redis.
     * Must be called before any connection, task, or authorization operation
     * that requires persistence.
     *
     * Distributes connections to each subsystem as follows:
     *   - AuthorizationService   ← MongoDB (roles, permissions)
     *   - ConversationRepository ← MongoDB (conversations, exchanges)
     *   - AgentOrchestrator      ← Redis   (traces, approvals)
     *   - McpGateway             ← MongoDB (MCP connections, tools, resources, prompts)
     *   - AgentGateway           ← MongoDB (A2A connections, agent cards)
     *
     * @param {object} opts
     * @param {object} opts.mongoDbConnection - Active MongoDB connection. Used by
     *                                          AuthorizationService, ConversationRepository,
     *                                          McpGateway, and AgentGateway.
     * @param {object} opts.redisConnection   - Active Redis connection. Used by
     *                                          AgentOrchestrator for TraceRepository
     *                                          and ApprovalRepository.
     * @returns {void}
     */
    setPersistConnections({ mongoDbConnection, redisConnection }) {
        this._authorizationService?.setPersistConnections({ mongoDbConnection });
        this._conversationService.Connection = mongoDbConnection;
        this._exchangeTraceService.Connection = mongoDbConnection;
        this._orchestrator.setPersistConnections({ redisConnection });
        this._mcpGateway.setPersistConnections({ mongoDbConnection });
        this._agentGateway.setPersistConnections({ mongoDbConnection });
        if (this._tenantService) this._tenantService.Connection = mongoDbConnection;
        if (this._accountService) this._accountService.Connection = mongoDbConnection;
    }

    // ─── 2. Pipeline handlers ─────────────────────────────────────────────────

    /**
     * Registers a named pipeline handler with AgentOrchestrator.
     *
     * Pipeline handlers intercept agent task traffic before it reaches the agent
     * (handleInput) and/or before the response is returned to the caller
     * (handleOutput). They are activated selectively per-agent via the `pipeline`
     * config stored in the AgentCard at a2aRegister() time.
     *
     * A handler may implement either or both methods. If a handler sets
     * context.blocked = true inside handleInput or handleOutput, the call is
     * interrupted and an error is thrown with context.blockReason as the message.
     *
     * @param {string} name    - Handler identifier referenced from the agent's
     *                           pipeline config. e.g. 'sanitizer', 'toxicity',
     *                           'pii-filter'.
     * @param {object} handler - Handler implementation object.
     * @param {Function} [handler.handleInput]  - async (context) => void.
     *                                            Called before the task is sent
     *                                            to the agent. May mutate
     *                                            context.message or set
     *                                            context.blocked / context.blockReason
     *                                            to abort the call.
     * @param {Function} [handler.handleOutput] - async (context) => void.
     *                                            Called after the agent response is
     *                                            received. May set context.blocked /
     *                                            context.blockReason to abort
     *                                            returning the response.
     * @returns {this} The AiGateway instance, for method chaining.
     *
     * @example
     *   gateway.a2aRegisterHandler('toxicity', {
     *     async handleInput(ctx)  { if (isToxic(ctx.message)) ctx.blocked = true; },
     *     async handleOutput(ctx) { if (isToxic(ctx.response)) ctx.blocked = true; },
     *   });
     */
    a2aRegisterHandler(name, handler) {
        this._orchestrator.registerHandler(name, handler);
        return this;
    }

    // ─── 3. MCP — connections ─────────────────────────────────────────────────

    /**
     * Adds a new MCP connection and immediately registers all its declared
     * capabilities (tools, resources, prompts) into McpRepository.
     *
     * Registration process for each capability type listed in `implements`:
     *   1. Paginates through the full capability list from the MCP server.
     *   2. Strips MongoDB-internal `$`-prefixed keys from each document.
     *   3. Attaches `annotations.connection` (connection name) and
     *      `annotations.enabled = true` to each capability.
     *   4. Prepends `connection.prefix` to every capability name if configured,
     *      to avoid name collisions across connections.
     *   5. Diffs against the previously stored list for that connection;
     *      capabilities no longer returned by the server are marked
     *      `annotations.deleted = true` rather than hard-deleted.
     *   6. Persists the merged list (current + soft-deleted) via McpRepository.
     *
     * Failures for individual capability types (e.g. the server does not support
     * resources) are caught and logged as warnings — a partial failure does not
     * block registration of the remaining types.
     *
     * @param {object}   connection
     * @param {string}   connection.name        - Unique connection name. Used as
     *                                            the lookup key for all subsequent
     *                                            operations on this connection.
     * @param {string}   connection.transport     - Registered transport name that
     *                                            determines the client type.
     *                                            e.g. 'http', 'stdio', 'websocket'
     * @param {string[]} connection.implements  - Capability types to register from
     *                                            this server. Any combination of
     *                                            'tools', 'resources', 'prompts'.
     * @param {string}   [connection.prefix]    - Optional string prepended to every
     *                                            capability name to avoid collisions
     *                                            when multiple connections expose
     *                                            identically-named tools.
     *                                            e.g. 'billing__' → 'billing__getInvoice'
     * @param {Array<{key:string,value:string}>} [connection.env]   - Environment variables
     *                                            injected into the child process.
     *                                            Only relevant for stdio transports.
     *                                            e.g. [{ key: 'API_TOKEN', value: '$MY_TOKEN' }]
     * @param {Array<{key:string,value:string}>} [connection.npmrc] - npm config entries written
     *                                            as a temporary .npmrc for private registry
     *                                            authentication. Only relevant for stdio transports
     *                                            that spawn npm packages via npx.
     *                                            e.g. [{ key: '@myscope:registry', value: 'https://...' }]
     * @param {string}   [connection.cwd]       - Working directory for the child
     *                                            process. Only relevant for stdio
     *                                            transports.
     * @returns {Promise<{ connection: string, registered: object, failed: object[] }>} See McpGateway._register().
     *
     * @example
     *   await gateway.mcpAddConnection({
     *     name:       'billing',
     *     transport:    'http',
     *     url:        'http://localhost:8080',
     *     implements: ['tools', 'resources'],
     *     prefix:     'billing__',
     *   });
     *
     * @example — stdio with private registry and env vars
     *   await gateway.mcpAddConnection({
     *     name:       'blz-mcp-restserver',
     *     transport:    'stdio',
     *     command:    'npx',
     *     implements: ['tools'],
     *     args:       ['-y', '-p', '@beesionllc/ai-gateway', '--', 'blz-mcp-restserver'],
     *     npmrc: [
     *       { key: '@blazedpath:registry', value: 'https://npm.example.com/repository/npm/' },
     *       { key: '//npm.example.com/repository/npm/:_auth', value: '$NPM_REGISTRY_AUTH' },
     *       { key: '//npm.example.com/repository/npm/:always-auth', value: 'true' },
     *     ],
     *     env: [
     *       { key: 'MONGODB_CONNECTION', value: '$LOCAL_MONGODB_CONNECTION' },
     *       { key: 'REDIS_CONNECTION',   value: '$LOCAL_REDIS_CONNECTION' },
     *     ],
     *   });
     */
    async mcpAddConnection(connection, metadata = {}) {
        const result = await this._mcpGateway.addConnection(this._withApprovalStatus(connection, metadata), metadata);
        this._contentGuard?.invalidate(); // its `guardrails` setting applies to its tools' results
        return result;
    }

    /**
     * Returns an MCP connection config by name.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<object|null>} Config object, or null if not found.
     */
    async mcpGetConnection(name, metadata = {}) {
        return this._mcpGateway.getConnection(name, metadata);
    }

    /**
     * Updates an existing MCP connection config and re-registers all its
     * capabilities from scratch.
     *
     * The full capability list is re-fetched from the server and diffed against
     * the previously stored list. Capabilities that no longer exist on the server
     * are marked `annotations.deleted = true` rather than hard-deleted, so that
     * historical references (e.g. in trace entries) remain resolvable.
     *
     * The connection config in ConnectionService is updated first; if the update
     * fails (e.g. connection not found), registration is not attempted.
     *
     * @param {object} connection - Connection config object with updated values.
     *                              Must include `name` to identify the target.
     *                              Any field present in the original config can
     *                              be updated: transport, url, implements, prefix, etc.
     * @returns {Promise<{ connection: string, registered: object, failed: object[] }>} See McpGateway._register().
     */
    async mcpUpdateConnection(connection, metadata = {}) {
        const result = await this._mcpGateway.updateConnection(this._withApprovalStatus(connection, metadata), metadata);
        this._contentGuard?.invalidate();
        return result;
    }

    /**
     * Re-fetches and re-registers all capabilities for an existing connection
     * without modifying the connection config itself.
     *
     * Follows the same registration process as mcpAddConnection: paginates
     * the capability list, diffs against the stored list, and persists the
     * result. Capabilities removed from the server are soft-deleted
     * (`annotations.deleted = true`).
     *
     * Use this method to sync McpRepository after the remote server's
     * capability list changes (e.g. after a server deployment that adds or
     * removes tools), or when triggered by an MCP
     * `notifications/tools/list_changed` server notification.
     *
     * @param {string} connectionName - Name of the connection to refresh.
     *                                  Must already exist in ConnectionService.
     * @returns {Promise<{ connection: string, registered: object, failed: object[] }>} See McpGateway._register().
     * @throws {Error} If the connection is not found in ConnectionService.
     */
    async mcpRefreshConnection(connectionName, metadata = {}) {
        return this._mcpGateway.refreshConnection(connectionName, metadata);
    }

    /**
     * Removes an MCP connection and hard-deletes all its registered capabilities
     * (tools, resources, prompts) from McpRepository.
     *
     * Unlike the soft-delete that occurs when capabilities disappear during a
     * refresh or update, this is a permanent deletion — all documents whose
     * `annotations.connection` matches connectionName are removed.
     *
     * Its tools are also taken out of the permissions that grant them by name: otherwise a
     * later connection publishing a tool with the same name would inherit the grant. That goes
     * first, so a failure leaves the connection in place and the removal can be repeated.
     *
     * @param {string} connectionName - Connection name to remove.
     * @returns {Promise<{ connection: string, permissions: Array<{ permission: string, tools: string[] }> }>}
     */
    async mcpRemoveConnection(connectionName, metadata = {}) {
        const permissions = this._authorizationService
            ? await this._authorizationService.revokeTools(await this._mcpGateway.listStoredToolNames(connectionName), metadata)
            : [];
        const result = await this._mcpGateway.removeConnection(connectionName, metadata);
        this._contentGuard?.invalidate();
        return { ...result, permissions };
    }

    /**
     * Returns the names of all registered MCP connections.
     *
     * @returns {Promise<string[]>}
     */
    async mcpListConnectionNames(metadata = {}) {
        return this._mcpGateway.listConnectionNames(metadata);
    }

    /**
     * Searches for MCP connections based on the provided filters.
     *
     * @param {object} [opts] - Search options.
     * @param {string} [opts.name] - Partial, case-insensitive match on connection name.
     * @param {string} [opts.description] - Partial, case-insensitive match on description.
     * @param {string[]} [opts.tags] - All listed tags must be present.
     * @param {boolean} [opts.enabled] - Filter by enabled status.
     * @param {number} [opts.limit=20] - Maximum number of results to return.
     * @param {number} [opts.offset=0] - Number of results to skip.
     * @param {'simple'} [opts.view] - Pass 'simple' to return only name and description.
     * @returns {Promise<{ connections: object[], total: number, limit: number, offset: number }>}
     */
    async mcpSearchConnections(opts = {}, metadata = {}) {
        return this._mcpGateway.searchConnections(opts, metadata);
    }

    /**
     * Returns the names of all registered MCP transport types.
     *
     * @returns {Promise<string[]>}
     */
    async mcpListTransportNames(metadata = {}) {
        return this._mcpGateway.listTransportNames(metadata);
    }

    // ─── 4. MCP — tools ───────────────────────────────────────────────────────

    /**
     * Lists registered MCP tools with cursor-based pagination.
     * Results are scoped to a single connection.
     *
     * @param {string} connectionName   - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]    - Opaque pagination cursor from a previous response.
     * @returns {Promise<{ tools: object[], nextCursor: string|null }>}
     * @throws {Error} If connectionName is missing or empty.
     */
    async mcpListTools(connectionName, opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        const page = await this._mcpGateway.listTools(connectionName, { ...opts, domains }, metadata);
        // Seen through the caller's tool transformation.
        return this.toolTransformationView ? this.toolTransformationView.page(page, metadata) : page;
    }

    /**
     * Returns a registered MCP tool schema by name.
     *
     * @param {string} toolName - Tool name (with prefix if applicable).
     * @returns {Promise<object|null>} Tool document, or null if not found.
     */
    async mcpGetTool(toolName, metadata = {}) {
        // By the name the caller sees: with a tool transformation, the original name of a renamed
        // or hidden tool is not found.
        if (this.toolTransformationView) return this.toolTransformationView.getVisible(toolName, metadata);
        return this._mcpGateway.getTool(toolName, metadata);
    }

    /**
     * A tool by its REGISTERED name — what agent configurations list — as the task's caller sees
     * it through its tool transformation (the version pinned in metadata.toolTransformation, or
     * the caller's Tenant's). Null when unknown or hidden for that caller. Used by agents to build
     * their LLM's tool list (AiExecutionService.buildMcpTools).
     *
     * @param {string} toolName - Registered (original) tool name.
     * @returns {Promise<object|null>}
     */
    async a2aGetTool(toolName, metadata = {}) {
        if (this.toolTransformationView) return this.toolTransformationView.getByOriginal(toolName, metadata);
        return this._mcpGateway.getTool(toolName, metadata);
    }

    /**
     * Persists a tool document into McpRepository, stamping it with the current
     * timestamp (`updatedAt`).
     *
     * Use this to manually upsert or patch a tool outside of the automatic
     * registration flow triggered by mcpAddConnection / mcpUpdateConnection /
     * mcpRefreshConnection. Typical use cases:
     *   - Override a tool's description to improve LLM tool selection.
     *   - Update `annotations` (e.g. set `annotations.enabled = false` to
     *     suppress the tool from agent tool lists without removing it).
     *   - Patch `inputSchema` to add descriptions or examples to parameters.
     *
     * This is an upsert — if the tool name does not exist it will be created;
     * if it does exist it will be replaced with the provided document.
     *
     * @param {object} tool     - Tool document to save. Must include `name`.
     *                            All other fields (description, inputSchema,
     *                            annotations, etc.) are persisted as provided.
     * @returns {Promise<object>} Saved tool document with `updatedAt` stamped.
     */
    async mcpSaveTool(tool, metadata = {}) {
        return this._mcpGateway.saveTool(tool, metadata);
    }

    /**
     * Invokes an MCP tool and returns its result.
     *
     * Resolution and validation steps performed internally by McpGateway:
     *   1. Looks up the tool document in McpRepository by name (prefixed or bare).
     *   2. Reads `annotations.connection` from the tool document to identify the
     *      owning connection.
     *   3. Validates `args` against the tool's `inputSchema` using JSON Schema.
     *      Throws a detailed validation error listing every failing property if
     *      validation fails.
     *   4. If the connection uses a `prefix`, strips it from the tool name before
     *      forwarding — the underlying MCP server only knows the unprefixed name.
     *   5. Forwards the call to the MCP client and returns the raw result.
     *
     * Enforces tool-level authorization via AuthorizationService when one is
     * configured, using metadata.origin.roles — same check a2aCallTool()
     * applies, but without trace recording (use a2aCallTool() within an
     * agent execution loop when a taskId and trace are available).
     *
     * @param {string} toolName   - Tool name as registered in McpRepository,
     *                              including any prefix configured on the
     *                              connection. e.g. 'billing__getInvoice'
     * @param {object} [args={}]  - Arguments matching the tool's inputSchema.
     *                              Validated before forwarding; an exception is
     *                              thrown with the full validation report if any
     *                              property fails.
     * @returns {Promise<{ content: any, isError: boolean }>}
     * @returns {any}     return.content  - Raw tool output as returned by the MCP
     *                                      server. Shape is tool-specific.
     * @returns {boolean} return.isError  - true if the MCP server reported a
     *                                      tool-level error. In this case content
     *                                      describes the error.
     * @throws {Error} If the caller's roles (metadata.origin.roles) are not authorized for this tool.
     * @throws {Error} If the tool is not found in McpRepository.
     * @throws {Error} If the tool has no `annotations.connection` annotation.
     * @throws {Error} If `args` fail JSON Schema validation against inputSchema.
     * @throws {Error} If the connection referenced by the tool is not found.
     */
    async mcpCallTool(toolName, args = {}, metadata = {}) {
        // Scopes, auth.adapter and role grants are checked by McpGateway.callTool itself (AccessPolicy).
        const view = this.toolTransformationView;
        const runtime = view ? await view.runtime(metadata) : null;
        if (!runtime) return this._mcpGateway.callTool(toolName, args, metadata);

        // Tool transformation: the name the caller sees → the
        // original, RBAC on the original before anything about the call is revealed, then the
        // LLM's arguments → the original ones. McpGateway only ever sees original names.
        const original = runtime.resolveCall(toolName);
        if (!original) throw new GatewayError(404, 'TOOL_NOT_FOUND', `Tool "${toolName}" not found`);
        await this._mcpGateway.requireToolAccess(original, metadata);
        const call = await view.prepare(runtime, toolName, args);
        let result;
        try {
            result = await this._mcpGateway.callTool(call.originalName, call.originalArgs, metadata);
        } catch (err) {
            const mapped = await view.error(call, err);
            if (mapped) return mapped;
            throw err;
        }
        return view.result(call, result);
    }

    // ─── 5. MCP — resources ───────────────────────────────────────────────────

    /**
     * Lists registered MCP resources with cursor-based pagination.
     * Results are scoped to a single connection.
     *
     * @param {string} connectionName   - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]    - Opaque pagination cursor from a previous response.
     * @returns {Promise<{ resources: object[], nextCursor: string|null }>}
     * @throws {Error} If connectionName is missing or empty.
     */
    async mcpListResources(connectionName, opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._mcpGateway.listResources(connectionName, { ...opts, domains }, metadata);
    }

    /**
     * Reads the content of an MCP resource by URI.
     *
     * Resolution steps performed internally by McpGateway:
     *   1. Looks up the resource document in McpRepository by URI.
     *   2. Reads `annotations.connection` to identify the owning MCP client.
     *   3. Forwards the read request to that client and returns the result.
     *
     * @param {string} uri - Resource URI exactly as registered in McpRepository
     *                       (e.g. 'file:///data/config.json',
     *                       'postgres://db/public/users').
     * @returns {Promise<object>} Resource content as returned by the MCP server.
     *                            Shape is server/resource-specific.
     * @throws {Error} If the resource URI is not found in McpRepository.
     * @throws {Error} If the resource has no `annotations.connection` annotation.
     */
    async mcpReadResource(uri, metadata = {}) {
        return this._mcpGateway.readResource(uri, metadata);
    }

    /**
     * Persists a resource document into McpRepository, stamping it with the
     * current timestamp (`updatedAt`).
     *
     * Use this to manually upsert or patch a resource outside of the automatic
     * registration flow. Typical use cases:
     *   - Update `annotations` (e.g. set `annotations.enabled = false`).
     *   - Override the description or metadata visible to admin UIs.
     *
     * @param {object} resource  - Resource document to save. Must include `uri`.
     * @returns {Promise<object>} Saved resource document with `updatedAt` stamped.
     */
    async mcpSaveResource(resource, metadata = {}) {
        return this._mcpGateway.saveResource(resource, metadata);
    }

    // ─── 6. MCP — prompts ─────────────────────────────────────────────────────

    /**
     * Lists registered MCP prompts with cursor-based pagination.
     * Results are scoped to a single connection.
     *
     * @param {string} connectionName   - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]    - Opaque pagination cursor from a previous response.
     * @returns {Promise<{ prompts: object[], nextCursor: string|null }>}
     * @throws {Error} If connectionName is missing or empty.
     */
    async mcpListPrompts(connectionName, opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._mcpGateway.listPrompts(connectionName, { ...opts, domains }, metadata);
    }

    /**
     * Returns a rendered MCP prompt by name with the given template arguments.
     *
     * Resolution steps performed internally by McpGateway:
     *   1. Looks up the prompt document in McpRepository by name.
     *   2. Reads the `connection` field to identify the owning MCP client.
     *   3. Forwards the getPrompt call to that client, which renders the template
     *      server-side and returns the result.
     *
     * @param {string} promptName  - Prompt name as registered in McpRepository.
     * @param {object} [args={}]   - Key/value pairs injected into the prompt
     *                               template. The accepted keys are defined by
     *                               the prompt's `arguments` schema on the server.
     * @returns {Promise<object>}  Rendered prompt as returned by the MCP server.
     *                             Typically contains a `messages` array in
     *                             OpenAI format ready for inclusion in an LLM call.
     * @throws {Error} If the prompt is not found in McpRepository.
     */
    async mcpGetPrompt(promptName, args = {}, metadata = {}) {
        return this._mcpGateway.getPrompt(promptName, args, metadata);
    }

    /**
     * Persists a prompt document into McpRepository, stamping it with the
     * current timestamp (`updatedAt`).
     *
     * Use this to manually upsert or patch a prompt outside of the automatic
     * registration flow. Typical use cases:
     *   - Update the description shown in admin UIs.
     *   - Override argument definitions (add descriptions, mark required).
     *   - Set `annotations.enabled = false` to suppress the prompt.
     *
     * @param {object} prompt    - Prompt document to save. Must include `name`.
     * @returns {Promise<object>} Saved prompt document with `updatedAt` stamped.
     */
    async mcpSavePrompt(prompt, metadata = {}) {
        return this._mcpGateway.savePrompt(prompt, metadata);
    }

    // ─── 7. MCP — search ──────────────────────────────────────────────────────

    /**
     * Offset-based search over registered MCP tools for admin/UI use.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]   - Exact match on connection name.
     * @param {string}   [opts.name]         - Partial, case-insensitive match on tool name.
     * @param {string}   [opts.description]  - Partial, case-insensitive match on description.
     * @param {string[]} [opts.tags]         - All listed tags must be present.
     * @param {number}   [opts.limit=20]     - Maximum number of results to return.
     * @param {number}   [opts.offset=0]     - Number of results to skip.
     * @param {'simple'} [opts.view]         - Pass 'simple' to return only name and description.
     * @returns {Promise<{ tools: object[], total: number, limit: number, offset: number }>}
     */
    async mcpSearchTools(opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        // view=original: the registered tools, untransformed — for the admin portal, even when the
        // admin's own Tenant has a tool transformation. Only security.toolTransformationAdminRoles.
        const original = opts.view === 'original';
        if (original) this.toolTransformations?.assertAdmin(metadata, 'see the tools untransformed (view=original)');
        const query = original ? { ...opts, view: undefined, domains } : { ...opts, domains };
        const page = await this._mcpGateway.searchTools(query, metadata);
        if (original || !this.toolTransformationView) return page;
        return this.toolTransformationView.page(page, metadata);
    }

    /**
     * A page of the tools this caller may call, as they see them: the Tenant's domains, then role
     * grants and API key scopes (on the original names), then the Tenant's tool transformation.
     * Only the tools of the page are read, so a page may be shorter than `limit` (hidden tools).
     * Calls are still authorized one by one.
     *
     * @param {object} [opts]
     * @param {number} [opts.limit=50]
     * @param {string|null} [opts.after] - `next` of the previous page (an original tool name).
     * @returns {Promise<{ tools: object[], next: string|null }>} `next` null on the last page.
     */
    async mcpSearchCallableTools({ limit = 50, after = null } = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        const names = await this._mcpGateway.listCallableToolNames({ domains }, metadata);
        let pending = after ? names.filter(n => n > after) : names;
        while (pending.length) {
            const page = pending.slice(0, limit);
            pending = pending.slice(limit);
            const stored = await this._mcpGateway.getTools(page, metadata);
            const { tools } = this.toolTransformationView ? await this.toolTransformationView.page({ tools: stored }, metadata) : { tools: stored };
            if (tools.length || !pending.length) return { tools, next: pending.length ? page.at(-1) : null };
        }
        return { tools: [], next: null };
    }

    /**
     * Offset-based search over registered MCP resources for admin/UI use.
     * Supports the same filters as mcpSearchTools.
     *
     * @param {object}   [opts] - See mcpSearchTools for available filters.
     * @returns {Promise<{ resources: object[], total: number, limit: number, offset: number }>}
     */
    async mcpSearchResources(opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._mcpGateway.searchResources({ ...opts, domains }, metadata);
    }

    /**
     * Offset-based search over registered MCP prompts for admin/UI use.
     * Supports the same filters as mcpSearchTools.
     *
     * @param {object}   [opts] - See mcpSearchTools for available filters.
     * @returns {Promise<{ prompts: object[], total: number, limit: number, offset: number }>}
     */
    async mcpSearchPrompts(opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._mcpGateway.searchPrompts({ ...opts, domains }, metadata);
    }

    // ─── 8. A2A — connections ─────────────────────────────────────────────────

    /**
     * Adds a new A2A agent connection to the registry.
     *
     * @param {object}   connection
     * @param {string}   connection.name    - Unique connection name.
     * @param {string}   connection.transport - Transport type. e.g. 'http', 'stdio'
     * @param {string}   [connection.command]  - Executable to spawn. Only relevant
     *                                           for stdio transports. e.g. 'npx', 'node'
     * @param {string[]} [connection.args]     - Arguments passed to the command.
     *                                           Only relevant for stdio transports.
     * @param {Array<{key:string,value:string}>} [connection.env]   - Environment variables
     *                                           injected into the child process.
     *                                           Only relevant for stdio transports.
     *                                           e.g. [{ key: 'AI_CREDENTIALS', value: '$LOCAL_AI_CREDENTIALS' }]
     * @param {Array<{key:string,value:string}>} [connection.npmrc] - npm config entries written
     *                                           as a temporary .npmrc for private registry
     *                                           authentication. Only relevant for stdio transports
     *                                           that spawn npm packages via npx.
     *                                           e.g. [{ key: '@myscope:registry', value: 'https://...' }]
     * @param {string}   [connection.cwd]       - Working directory for the child process.
     *                                           Only relevant for stdio transports.
     * @returns {Promise<{ connection: string }>}
     *
     * @example — http transport
     *   await gateway.a2aAddConnection({
     *     name:    'my-agent-server',
     *     transport: 'http',
     *     url:     'http://localhost:9090',
     *   });
     *
     * @example — stdio transport with private registry and env vars
     *   await gateway.a2aAddConnection({
     *     name:    'blz-agent-server',
     *     transport: 'stdio',
     *     command: 'npx',
     *     args:    ['-y', '-p', '@beesionllc/ai-gateway', '--', 'blz-agent-server'],
     *     npmrc: [
     *       { key: '@blazedpath:registry', value: 'https://npm.example.com/repository/npm/' },
     *       { key: '//npm.example.com/repository/npm/:_auth', value: '$NPM_REGISTRY_AUTH' },
     *       { key: '//npm.example.com/repository/npm/:always-auth', value: 'true' },
     *     ],
     *     env: [
     *       { key: 'MONGODB_CONNECTION', value: '$LOCAL_MONGODB_CONNECTION' },
     *       { key: 'AI_CREDENTIALS',     value: '$LOCAL_AI_CREDENTIALS' },
     *     ],
     *   });
     */
    async a2aAddConnection(connection, metadata = {}) {
        return this._agentGateway.addConnection(connection, metadata);
    }

    /**
     * Returns an A2A connection config by name.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<object|null>} Config object, or null if not found.
     */
    async a2aGetConnection(name, metadata = {}) {
        return this._agentGateway.getConnection(name, metadata);
    }

    /**
     * Updates an existing A2A connection config.
     *
     * @param {object} connection - Connection config object with updated values. Must include `name`.
     * @returns {Promise<{ connection: string }>}
     */
    async a2aUpdateConnection(connection, metadata = {}) {
        return this._agentGateway.updateConnection(connection, metadata);
    }

    /**
     * Removes an A2A connection from the registry and flushes its cached client
     * instance.
     *
     * Unlike mcpRemoveConnection, removing an A2A connection does not cascade to
     * agent cards — agents registered on this connection remain in AgentRepository
     * and can still be queried, but any attempt to invoke them (sendTask, getTask,
     * etc.) will fail because the client is no longer available.
     *
     * @param {string} connectionName - Connection name to remove.
     * @returns {Promise<{ connection: string }>}
     */
    async a2aRemoveConnection(connectionName, metadata = {}) {
        return this._agentGateway.removeConnection(connectionName, metadata);
    }

    /**
     * Returns the names of all registered A2A connections.
     *
     * @returns {Promise<string[]>}
     */
    async a2aListConnectionNames(metadata = {}) {
        return this._agentGateway.listConnectionNames(metadata);
    }

    /**
     * Searches for A2A connections based on the provided filters.
     *
     * @param {object} [opts] - Search options.
     * @param {string} [opts.name] - Partial, case-insensitive match on connection name.
     * @param {string} [opts.description] - Partial, case-insensitive match on description.
     * @param {string[]} [opts.tags] - All listed tags must be present.
     * @param {boolean} [opts.enabled] - Filter by enabled status.
     * @param {number} [opts.limit=20] - Maximum number of results to return.
     * @param {number} [opts.offset=0] - Number of results to skip.
     * @param {'simple'} [opts.view] - Pass 'simple' to return only name and description.
     * @returns {Promise<{ connections: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchConnections(opts = {}, metadata = {}) {
        return this._agentGateway.searchConnections(opts, metadata);
    }

    /**
     * Returns the names of all registered A2A transport types.
     *
     * @returns {Promise<string[]>}
     */
    async a2aListTransportNames(metadata = {}) {
        return this._agentGateway.listTransportNames(metadata);
    }

    // ─── 9. A2A — agent management ────────────────────────────────────────────

    /**
     * Registers an agent by fetching its AgentCard from the remote server,
     * applying local overrides, and persisting the result in AgentRepository.
     *
     * Registration process:
     *   1. Resolves the client for `connectionName` via ConnectionService.
     *   2. Fetches the canonical AgentCard from the server using `config.name`.
     *   3. If `config.overrides` is provided and non-empty, applies them:
     *      - `overrides.description` replaces the top-level card description.
     *      - `overrides.skills` is matched by `id`; matching entries have their
     *        `name` and/or `description` replaced.
     *      Stamps `registeredAt`, `healthy = true`, and `lastCheck` on the card.
     *   4. Attaches `card.metadata`:
     *      - `metadata.connection`    — the connection name, used by task lifecycle
     *        methods to resolve the correct client without re-fetching the card.
     *      - `metadata.pipeline`      — the pipeline config stored for use by
     *        AgentOrchestrator at runtime to activate the appropriate input/output
     *        handlers for this agent.
     *      - `metadata.originalCard`  — a deep copy of the unmodified server card,
     *        preserved for audit and diff purposes.
     *   5. Persists the final card via AgentRepository (upsert by agent name).
     *
     * @param {string}   connectionName                    - Name of the A2A
     *                                                       connection where the
     *                                                       agent lives. Must be
     *                                                       already registered via
     *                                                       a2aAddConnection().
     * @param {object}   config                            - Agent configuration.
     * @param {string}   config.name                       - Agent name as known by
     *                                                       the remote server.
     * @param {object}   [config.overrides]                - Optional local overrides
     *                                                       applied on top of the
     *                                                       server card.
     * @param {string}   [config.overrides.description]    - Replaces the agent's
     *                                                       top-level description.
     * @param {object[]} [config.overrides.skills]         - Per-skill overrides.
     *                                                       Each entry: { id, name?,
     *                                                       description? }. Matched
     *                                                       by skill `id`; unmatched
     *                                                       skills are left unchanged.
     * @param {object}   [config.pipeline]                 - Pipeline/runtime config
     *                                                       stored in card metadata.
     *                                                       Consumed by
     *                                                       AgentOrchestrator.sendTask
     *                                                       to decide which handlers
     *                                                       to activate.
     * @param {string[]} [config.pipeline.input]           - List of handler names
     *                                                       to run on the input
     *                                                       (before the task is sent).
     * @param {string[]} [config.pipeline.output]          - List of handler names
     *                                                       to run on the output
     *                                                       (after the response is
     *                                                       received).
     * @returns {Promise<void>}
     * @throws {Error} If the connection is not found or the server returns no card.
     */
    async a2aRegister(connectionName, config, metadata = {}) {
        return this._agentGateway.register(connectionName, config, metadata);
    }

    /**
     * Removes an agent's card from the registry (POST /a2a/agents/register adds it back).
     *
     * @param {string} agentName
     * @returns {Promise<{ name: string, removed: boolean }>}
     */
    async a2aUnregister(agentName, metadata = {}) {
        return this._agentGateway.unregister(agentName, metadata);
    }

    /**
     * Makes the registry match the catalog of a connection's agent server: every
     * agent it hosts is registered with its current card, cards of agents it no
     * longer hosts are removed; overrides and pipeline of each agent are kept.
     *
     * @param {string} connectionName
     * @returns {Promise<{ connection: string, registered: string[], removed: string[], failed: object[] }>}
     */
    async a2aRefreshConnection(connectionName, metadata = {}) {
        return this._agentGateway.refreshConnection(connectionName, metadata);
    }

    /**
     * Agent server → registry publication (A2A curated registry): only the agent
     * server of `connectionName` (authenticated as that name) may publish; each
     * card is fetched from the connection, never taken from the caller.
     *
     * @param {string} connectionName
     * @param {{ agents?: string[], removed?: string[], replace?: boolean }} update
     * @returns {Promise<{ connection: string, registered: string[], removed: string[], failed: object[] }>}
     */
    async a2aPublishAgents(connectionName, update = {}, metadata = {}) {
        return this._agentGateway.publishAgents(connectionName, update, metadata);
    }

    /**
     * Lists registered agent cards with cursor-based pagination.
     *
     * @param {object} opts
     * @param {string} opts.connection  - Required. Exact match on connection name.
     * @param {string} [opts.cursor]    - Opaque pagination cursor from a previous response.
     * @param {number} [opts.limit]     - Maximum results per page.
     * @returns {Promise<{ cards: object[], nextCursor: string|null }>}
     * @throws {Error} If opts.connection is missing or empty.
     */
    async a2aListCards(opts = {}, metadata = {}) {
        // Pre-existing bug fix: this used to call this._agentGateway.listCards(opts, metadata)
        // — AgentGateway.listCards(connectionName, opts, metadata) needs connectionName as
        // its own positional string arg, so opts.connection (documented above as required)
        // was never actually extracted; the whole opts object landed in connectionName instead.
        const domains = await this._resolveDomains(metadata);
        return this._agentGateway.listCards(opts.connection, { ...opts, domains }, metadata);
    }

    /**
     * Returns the AgentCard for a registered agent by name.
     *
     * The card contains the full agent definition: description, skills, metadata
     * (connection name, pipeline config, original server card). It is the primary
     * document used by AgentOrchestrator to route tasks and activate pipeline
     * handlers.
     *
     * @param {string} agentName - Agent name as registered via a2aRegister().
     * @returns {Promise<object>} AgentCard document.
     * @throws {Error} If the agent is not registered in AgentRepository.
     */
    async a2aGetCard(agentName, metadata = {}) {
        return this._agentGateway.getCard(agentName, metadata);
    }

    /**
     * Returns the welcome message for a given agent skill, with template
     * variables resolved from the provided data object.
     *
     * Resolves the owning connection from the AgentCard's `metadata.connection`
     * field, then delegates the template rendering to the underlying A2A client.
     * The welcome message is typically shown to the user at the start of a
     * conversation to set expectations for the skill.
     *
     * @param {string} agentName  - Agent name as registered via a2aRegister().
     * @param {string} skill      - Skill ID as defined in the AgentCard.
     * @param {object} [data={}]  - Variables injected into the welcome message
     *                              template. Keys and their meaning are defined
     *                              by each agent's skill configuration.
     * @returns {Promise<string>} Rendered welcome message string.
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aWelcome(agentName, skill, data = {}, metadata = {}) {
        return this._agentGateway.welcome(agentName, skill, data, metadata);
    }

    // ─── 10. A2A — search ─────────────────────────────────────────────────────

    /**
     * Offset-based search over registered agent cards for admin/UI use.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]   - Exact match on connection name.
     * @param {string}   [opts.name]         - Partial, case-insensitive match on agent name.
     * @param {string}   [opts.description]  - Partial, case-insensitive match on description.
     * @param {string}   [opts.skill]        - Partial match on skills.id or skills.name.
     * @param {number}   [opts.limit=20]     - Maximum number of results to return.
     * @param {number}   [opts.offset=0]     - Number of results to skip.
     * @param {'simple'} [opts.view]         - Pass 'simple' to return only name and description.
     * @returns {Promise<{ cards: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchCards(opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._agentGateway.searchCards({ ...opts, domains }, metadata);
    }

    /**
     * Offset-based search over skills across all registered agents for admin/UI use.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]       - Exact match on connection name.
     * @param {string}   [opts.cardName]         - Partial match on agent card name.
     * @param {string}   [opts.cardDescription]  - Partial match on agent card description.
     * @param {string}   [opts.id]               - Partial match on skill id.
     * @param {string}   [opts.name]             - Partial match on skill name.
     * @param {string}   [opts.description]      - Partial match on skill description.
     * @param {number}   [opts.limit=20]         - Maximum number of results to return.
     * @param {number}   [opts.offset=0]         - Number of results to skip.
     * @param {'simple'} [opts.view]             - Pass 'simple' to return only skill id, name, and description.
     * @returns {Promise<{ skills: Array<{ agentName: string, skill: object }>, total: number, limit: number, offset: number }>}
     */
    async a2aSearchSkills(opts = {}, metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._agentGateway.searchSkills({ ...opts, domains }, metadata);
    }

    // ─── 11. A2A — task lifecycle ─────────────────────────────────────────────

    /**
     * Sends a new task to a named agent via AgentOrchestrator.
     *
     * This is the entry point for initiating agent execution from outside the
     * internal orchestration loop. It differs from a2aDelegateTask() in that it
     * is intended for external callers (API controllers, UI backends) rather than
     * for agent-to-agent delegation within a running execution.
     *
     * Internally, AgentOrchestrator.sendTask:
     *   1. Resolves `roles` from `metadata` and `skill` from `payload.message.metadata`.
     *      Roles are never read from `payload.message.metadata` — that object is
     *      client-supplied and must not be trusted for authorization decisions.
     *   2. If AuthorizationService is configured, checks that at least one role is
     *      permitted to invoke the skill (format: `{agentName}__{skill}`).
     *      Throws if not authorized.
     *   3. Fetches the AgentCard and builds a pipeline execution context.
     *   4. Runs the `pipeline.input` handlers defined in the card's metadata.
     *      If any handler sets context.blocked, throws with the block reason.
     *   5. Forwards the task to AgentGateway.sendTask, which routes it to the
     *      correct A2A client. Returns a Task with state 'submitted'.
     *   6. Runs the `pipeline.output` handlers on the response.
     *      If any handler sets context.blocked, throws with the block reason.
     *
     * @param {string} agentName       - Agent name as registered via a2aRegister().
     * @param {object} payload         - A2A TaskSendParams.
     * @param {string} [payload.id]    - Optional task ID. If omitted, the agent
     *                                   generates one.
     * @param {object} payload.message - A2A message object.
     * @param {object} [payload.message.metadata]
     * @param {string} [payload.message.metadata.skill]    - Skill to invoke.
     *                                                        Defaults to '' if omitted.
     * @param {object}   [metadata={}]              - Trusted caller metadata, resolved by the
     *                                                adapter from the JWT/session context
     *                                                (never from the request body)..
     * @param {string[]} [metadata.origin.roles=[]]    - Caller roles used for skill authorization.
     *                                                Defaults to [] (deny by default) if omitted.
     * @param {string}   [metadata.origin.username]    - Caller username, forwarded to pipeline
     *                                                context and trace — never read from
     *                                                payload.message.metadata.
     * @returns {Promise<object>} Task object with state 'submitted'.
     * @throws {Error} If no role in `metadata.origin.roles` is authorized to execute the skill.
     * @throws {Error} If an input or output pipeline handler blocks the request.
     */
    async a2aSendTask(agentName, payload, metadata = {}) {
        // Authorized by Orchestrator.sendTask (AccessPolicy: auth.adapter and role grants).
        return this._orchestrator.sendTask(agentName, payload, metadata);
    }

    /**
     * Returns the current state of a task by ID.
     *
     * Delegates directly to the A2A client for the agent — no local state is
     * consulted. The task object returned reflects the live state held by the
     * remote agent server.
     *
     * @param {string} agentName - Agent name as registered via a2aRegister().
     * @param {string} taskId    - Task ID returned by a2aSendTask() or a2aReplyTask().
     * @returns {Promise<object>} Task object. Relevant fields:
     * @returns {string}   return.id               - Task ID.
     * @returns {object}   return.status           - Task status block.
     * @returns {string}   return.status.state     - One of: 'submitted' | 'working' |
     *                                               'completed' | 'failed' |
     *                                               'cancelled' | 'input-required'.
     * @returns {string}   [return.status.message] - Human-readable status message.
     * @returns {object[]} [return.artifacts]      - Output artifacts. Each artifact
     *                                               has a `parts` array; text output
     *                                               is at parts[0].text.
     * @returns {object}   [return.usage]          - Token usage accumulated by the
     *                                               task: { inputTokens, outputTokens }.
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aGetTask(agentName, taskId, metadata = {}) {
        return this._agentGateway.getTask(agentName, taskId, metadata);
    }

    /**
     * Cancels a task if it has not yet reached a terminal state.
     *
     * @param {string} agentName - Agent name as registered via a2aRegister().
     * @param {string} taskId    - Task ID to cancel.
     * @returns {Promise<object>} Task object with state 'canceled'.
     * @throws {Error} If the task is already in a terminal state
     *                 (completed, failed, cancelled, input-required).
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aCancelTask(agentName, taskId, metadata = {}) {
        return this._agentGateway.cancelTask(agentName, taskId, metadata);
    }

    /**
     * Resumes a paused (input-required) task by sending a user reply message.
     *
     * Use this when a previous a2aSendTask() or a2aReplyTask() call resulted in a
     * task with state 'input-required', meaning the agent is waiting for the user
     * to provide additional information before it can continue.
     *
     * @param {string} agentName - Agent name as registered via a2aRegister().
     * @param {string} taskId    - Task ID of the paused task to resume.
     * @param {object} payload
     * @param {object} payload.message - A2A message object containing the user's
     *                                   reply. Same shape as the original message
     *                                   in a2aSendTask().
     * @returns {Promise<object>} Updated Task object, typically back to state
     *                            'submitted' or 'working'.
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aReplyTask(agentName, taskId, payload, metadata = {}) {
        return this._agentGateway.replyTask(agentName, taskId, payload, metadata);
    }

    /**
     * Marks a task as failed with the given error message.
     *
     * Use this to forcefully fail a task from outside the execution loop —
     * for example, when a timeout or external condition makes it impossible
     * to complete the task normally.
     *
     * @param {string} agentName    - Agent name as registered via a2aRegister().
     * @param {string} taskId       - Task ID to mark as failed.
     * @param {string} errorMessage - Human-readable description of the failure
     *                                reason, stored in the task's status message.
     * @returns {Promise<object>} Task object with state 'failed'.
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aFailTask(agentName, taskId, errorMessage, metadata = {}) {
        return this._agentGateway.failTask(agentName, taskId, errorMessage, metadata);
    }

    /**
     * Deletes a task from the repository.
     *
     * Hard-deletes the task record. Does not cancel the task first — if the task
     * is still running, deleting it will orphan the execution. Call a2aCancelTask()
     * before a2aDeleteTask() if the task may still be active.
     *
     * @param {string} agentName - Agent name as registered via a2aRegister().
     * @param {string} taskId    - Task ID to delete.
     * @returns {Promise<void>}
     * @throws {Error} If the agent is not registered or has no connection info.
     */
    async a2aDeleteTask(agentName, taskId, metadata = {}) {
        return this._agentGateway.deleteTask(agentName, taskId, metadata);
    }

    // ─── 12. A2A — execution ──────────────────────────────────────────────────

    /**
     * Sends a request to the LLM with lifecycle tracing.
     * Delegates to AgentOrchestrator.
     *
     * Drives a single LLM turn within the agent orchestration loop. Internally
     * handles all observability traces for the turn: task_start (on the first turn
     * only), llm_call (before the request), llm_response (on success), and
     * completed / input_required / error (on terminal outcomes).
     *
     * The caller is responsible for building the full message history in OpenAI
     * format before each call and for appending the assistant and tool-result
     * messages returned by this method before the next turn.
     *
     * @param {string} taskId   - Task ID that scopes every trace entry written
     *                            during this turn.
     * @param {object} request  - LLM request payload forwarded to the model.
     * @param {string}   request.taskId       - Mirror of the outer taskId; used
     *                                          internally for correlation.
     * @param {number}   request.turn         - Zero-based turn counter within the
     *                                          current execution. Used to gate the
     *                                          task_start trace (emitted only when
     *                                          turn === 0).
     * @param {object[]} request.messages     - Full conversation history in OpenAI
     *                                          format: system → user → assistant /
     *                                          tool alternating pairs. Must include
     *                                          all prior turns so the model has
     *                                          complete metadata.
     * @param {object}   request.llm          - LLM configuration object.
     * @param {string}     request.llm.id         - LLM provider/connection ID.
     * @param {string}     request.llm.model      - Model identifier (e.g.
     *                                              'gpt-4o', 'claude-3-5-sonnet').
     * @param {number}     [request.llm.temperature] - Sampling temperature.
     * @param {string}     request.llm.username   - Username of the caller; injected
     *                                              into the LLM config so the
     *                                              provider layer can annotate the
     *                                              call for billing / audit.
     * @param {object[]}  [request.tools]      - Available tools in OpenAI function
     *                                           format. Omit or pass undefined when
     *                                           no tools should be offered to the
     *                                           model.
     * @param {string}    [request.tool_choice] - Tool-choice strategy passed
     *                                            directly to the model API.
     *                                            Typically 'auto' when tools are
     *                                            present, omitted otherwise.
     * @param {object}  [opts={}]             - Additional options forwarded to the
     *                                          orchestrator.
     * @param {boolean}  [opts.isFirstTurn]   - When true, signals the orchestrator
     *                                          to emit the task_start trace before
     *                                          the llm_call trace.
     * @param {object}   [opts.taskContext]   - Task metadata attached to
     *                                          every trace entry for this turn.
     * @param {string}     [opts.taskContext.agentName] - Name of the running agent.
     * @param {string}     [opts.taskContext.skill]     - Skill ID being executed.
     * @param {string}     [opts.taskContext.username]  - Username of the caller.
     * @param {string[]}     [opts.taskContext.roles]      - Caller roles used for
     *                                                    authorization checks on
     *                                                    subsequent tool calls.
     * @param {number}   [opts.turns]         - Current turn index; forwarded for
     *                                          trace correlation.
     * @returns {Promise<object>} Normalized LLM response object.
     * @returns {string}   return.stopReason  - Terminal reason for this turn.
     *                                          One of: 'end_turn' | 'tool_use' |
     *                                          'input_required' | 'max_tokens' |
     *                                          'content_filter'.
     * @returns {string}   [return.message]   - Text content of the assistant reply.
     *                                          Present when stopReason is 'end_turn'
     *                                          or 'input_required'.
     * @returns {string}   [return.question]  - Clarifying question surfaced to the
     *                                          caller. Present when stopReason is
     *                                          'input_required'.
     * @returns {object[]} [return.toolCalls] - Tool invocations requested by the
     *                                          model. Present when stopReason is
     *                                          'tool_use'. Each entry has the shape:
     *                                          { id, name, input }.
     * @returns {object}   [return.usage]     - Token consumption for this turn.
     * @returns {number}     return.usage.inputTokens  - Prompt tokens consumed.
     * @returns {number}     return.usage.outputTokens - Completion tokens generated.
     * @throws  {Error} Re-throws any provider-level or network error after writing
     *                  an error trace entry. The caller (AgentExecution._run) is
     *                  responsible for catching this and marking the task as failed.
     * @see AgentOrchestrator.send()
     */
    async a2aSend(taskId, request, opts = {}, metadata = {}) {
        return this._orchestrator.send(taskId, request, opts, metadata);
    }

    /**
     * Calls an MCP tool with authorization check and trace recording.
     * Verifies the tool is permitted for the given role before forwarding the call.
     * Delegates to AgentOrchestrator.
     *
     * Executes a single MCP tool call within an agent turn. The 'mcp__' prefix is
     * stripped by the caller (AgentExecution._dispatchToolCall) before this method
     * is invoked, so toolName always arrives without a namespace prefix.
     *
     * The role-based authorization check is performed here, before the call is
     * forwarded to the MCP layer. If the tool is not permitted for the given role
     * the call is rejected without touching the external service.
     *
     * All observability (mcp_call, mcp_result, mcp_error traces) is handled
     * internally by the orchestrator.
     *
     * @param {string}  taskId        - Task ID that scopes the mcp_call /
     *                                  mcp_result / mcp_error trace entries.
     * @param {string}  toolName      - Bare tool name, without any 'mcp__' or
     *                                  other namespace prefix. Examples:
     *                                  'read_file', 'search_web',
     *                                  'create_jira_ticket'.
     * @param {object}  [args={}]     - Key/value arguments matching the tool's
     *                                  inputSchema exactly. Passed through as-is
     *                                  to the MCP server; validation is delegated
     *                                  to the server itself.
     * @param {object}  [metadata={}] - Caller metadata forwarded to the
     *                                  orchestrator and MCP layer..
     * @param {string[]}  [metadata.origin.roles=[]] - Caller roles used for the
     *                                  authorization check. Resolved from the
     *                                  task's own metadata by
     *                                  AgentExecution._dispatchToolCall before
     *                                  being passed here.
     * @returns {Promise<{ content: any, isError: boolean }>}
     * @returns {any}     return.content  - Raw tool output. May be a string, an
     *                                      array of MCP content blocks, or a plain
     *                                      object. Normalized to a string by
     *                                      AgentExecution._normalizeMcpContent
     *                                      before being appended to the message
     *                                      history as a 'tool' role message.
     * @returns {boolean} return.isError  - true if the MCP server reported a
     *                                      tool-level error (as opposed to a
     *                                      transport/network error). When true,
     *                                      the content describes the error and the
     *                                      orchestration loop continues normally,
     *                                      allowing the LLM to handle the failure.
     * @throws  {Error} Throws on transport-level failures (network error,
     *                  MCP server unreachable, auth rejection). The caller
     *                  (AgentExecution._dispatchToolCall) catches this and returns
     *                  a synthetic error result so the loop can continue.
     * @see AgentOrchestrator.callTool()
     */
    async a2aCallTool(taskId, toolName, args = {}, metadata) {
        // Authorized by Orchestrator.callTool (AccessPolicy: scopes, auth.adapter, roles).
        return this._orchestrator.callTool(taskId, toolName, args, metadata);
    }

    /**
     * Delegates a task to a sub-agent with polling, usage accumulation, and trace
     * recording. Delegates to AgentOrchestrator.
     *
     * Used when the LLM selects a tool whose name matches the 'a2a__' prefix
     * convention (e.g. 'a2a__summarizerAgent__summarize'). The calling agent
     * (parent) pauses execution of that tool call and waits for the sub-agent to
     * reach a terminal state before resuming.
     *
     * Token usage consumed by the sub-agent is returned in the result (see
     * `return.usage` below) rather than accumulated by mutating a caller-supplied
     * object — this call crosses the gateway/agent-server process boundary, so a
     * shared mutable reference wouldn't survive the round trip. The caller
     * (AgentExecution._dispatchToolCall) is responsible for folding it into the
     * parent task's running total.
     *
     * All observability (agent_call, a2a_result traces) is handled internally by
     * the orchestrator.
     *
     * @param {object} opts                    - Delegation options.
     * @param {string} opts.parentTaskId       - ID of the parent task that is
     *                                           initiating the delegation. Used to
     *                                           link the sub-task in the trace and
     *                                           to scope usage accumulation.
     * @param {string} opts.agentName          - Name of the target sub-agent to
     *                                           instantiate. Resolved from the
     *                                           second segment of the 'a2a__' tool
     *                                           name by AgentExecution.
     *                                           _dispatchToolCall.
     * @param {string} opts.skill              - Skill ID to execute on the
     *                                           sub-agent. Resolved from the third
     *                                           segment of the 'a2a__' tool name.
     * @param {string} opts.instruction        - Natural-language instruction for
     *                                           the sub-agent. Mapped from
     *                                           call.input.task by the caller.
     * @param {object} opts.data               - Full input object passed by the
     *                                           LLM as the tool call arguments
     *                                           (call.input). May contain fields
     *                                           beyond 'task' that the sub-agent's
     *                                           skill requires.
     * @param {object} opts.metadata           - The parent task's metadata, forwarded
     *                                           to the sub-agent (conversationId,
     *                                           rootTaskId, hopCount...)..
     * @param {object} [metadata]              - The caller's identity, resolved by the
     *                                           transport (IdentityResolver): for an
     *                                           agent server, the end user's roles and
     *                                           username it relays. Its `origin` is the
     *                                           one delegation is authorized with: an
     *                                           `origin` inside opts.metadata is ignored,
     *                                           since the caller writes it.
     * @returns {Promise<{ artifact: any, isError: boolean, usage: { inputTokens: number, outputTokens: number, cacheWriteTokens: number, cacheReadTokens: number, total: number } }>}
     * @returns {any}     return.artifact - The final output produced by the
     *                                      sub-agent upon reaching the 'completed'
     *                                      state. Returned as-is to the caller and
     *                                      used directly as the tool result content
     *                                      in the parent message history.
     * @returns {boolean} return.isError  - true if the sub-agent reached the
     *                                      'failed' state. When true, artifact
     *                                      contains the error description and the
     *                                      parent loop continues normally, allowing
     *                                      the LLM to handle the downstream
     *                                      failure.
     * @returns {object}  return.usage    - Token usage billed by the sub-agent's
     *                                      task. The caller must add this to its
     *                                      own running total — it is not
     *                                      accumulated automatically.
     * @see AgentOrchestrator.delegateTask()
     */
    async a2aDelegateTask(opts, metadata = {}) {
        // Orchestrator.delegateTask authorizes with opts.metadata.origin. opts.metadata is the parent
        // task's metadata as the caller sent it: an agent server sends roles and username at its top
        // level and no origin, so delegating was always refused (Roles ""), and an origin written
        // there would be roles the caller picked. The origin is the identity the transport resolved
        // (IdentityResolver: the end user's, when a trusted agent server relays it). An in-process
        // caller hands no resolved origin: its own opts.metadata.origin stays.
        // opts.metadata is deserialized from the wire, so it can't carry the non-enumerable caller
        // credential: the bearer the trusted envelope carried moves onto it too, so the sub-agent's
        // MCP calls keep acting as the same end user.
        const forwarded = { ...(opts?.metadata || {}) };
        if (metadata?.origin) forwarded.origin = metadata.origin;
        opts = { ...opts, metadata: CallerCredentials.copy(metadata, forwarded) };
        return this._orchestrator.delegateTask(opts, metadata);
    }

    // ─── 13. A2A — trace ──────────────────────────────────────────────────────

    /**
     * Returns all trace entries for a task in chronological order.
     *
     * Trace entries are written to Redis by AgentOrchestrator during execution.
     * Each entry has the shape: { taskId, type, data, timestamp }.
     *
     * Possible entry types and their `data` payloads:
     *   task_start        — { agentName, skill, username, roles }
     *   llm_call          — { turn, messageCount, tools: string[] }
     *   llm_response      — { turn, message, stopReason, usage, latency }
     *   completed         — { turns }
     *   input_required    — { question }
     *   error             — { message, stack }
     *   mcp_call          — { tool, input }
     *   mcp_result        — { tool, isError, content }
     *   mcp_error         — { tool, error }
     *   agent_call        — { agent, skill, instruction, delegatedTaskId }
     *   a2a_result        — { agent, skill, state, inputTokens, outputTokens,
     *                         isError, artifact }
     *   approval_granted  — { approvalId, reviewedBy, reviewNote, approvedBy }
     *   approval_rejected — { approvalId, reviewedBy, reviewNote, approvedBy }
     *
     * Trace writes are best-effort — a Redis failure during execution does not
     * interrupt the task. As a result, the trace for a failed task may be
     * incomplete.
     *
     * @param {string} taskId - Task ID.
     * @returns {Promise<object[]>} Ordered list of trace entry objects,
     *                              oldest first.
     */
    async a2aGetTrace(taskId, metadata = {}) {
        return this._orchestrator.getTrace(taskId, metadata);
    }

    /**
     * Returns the full delegation tree for a task: the same entries as
     * a2aGetTrace(), but every `agent_call` entry gets a nested `trace`
     * field holding the recursively-built trace of its `delegatedTaskId`.
     *
     * Useful to inspect an entire A2A delegation chain (parent + all
     * descendant sub-tasks) in a single call instead of following
     * `delegatedTaskId` by hand across repeated a2aGetTrace() calls.
     *
     * @param {string} taskId - Root task ID.
     * @returns {Promise<object[]>} Ordered list of trace entry objects,
     *                              oldest first, with delegated sub-traces
     *                              nested under `trace`.
     * @see AgentOrchestrator.getTraceComplete()
     */
    async a2aGetTraceComplete(taskId, metadata = {}) {
        return this._orchestrator.getTraceComplete(taskId, metadata);
    }

    /**
     * Deletes all trace entries for a task from Redis.
     *
     * This is a permanent hard-delete. Use before retrying a task or when
     * discarding a completed task's observability data to free Redis memory.
     *
     * @param {string} taskId - Task ID whose trace entries should be deleted.
     * @returns {Promise<void>}
     */
    async a2aDeleteTrace(taskId, metadata = {}) {
        return this._orchestrator.deleteTrace(taskId, metadata);
    }

    // ─── 14. A2A — approval gate ──────────────────────────────────────────────

    /**
     * Returns all pending approval entries for a given approver role.
     *
     * Approval entries are created by AgentOrchestrator when a task requires
     * human review before execution can continue. They are stored in Redis via
     * ApprovalRepository.
     *
     * Each approval entry has at minimum:
     *   id         — approval entry ID
     *   taskId     — the task awaiting review
     *   approvedBy — the role name that must approve (matches the `approvedBy`
     *                parameter passed here)
     *   status     — 'pending'
     *
     * @param {string} approvedBy - Approver role name used to filter results.
     *                              e.g. 'Collections.Supervisor'
     * @returns {Promise<object[]>} List of pending approval objects for this role.
     *                              Returns an empty array if none are found.
     */
    async a2aGetPendingApprovals(approvedBy, metadata = {}) {
        return this._orchestrator.getPendingApprovals(approvedBy, metadata);
    }

    /**
     * Returns a specific approval entry by ID.
     *
     * @param {string} approvalId - Approval entry ID.
     * @returns {Promise<object|null>} Approval object, or null if not found.
     */
    async a2aGetApproval(approvalId, metadata = {}) {
        return this._orchestrator.getApproval(approvalId, metadata);
    }

    /**
     * Approves a pending task, allowing its execution to continue.
     *
     * Updates the approval entry to `status: 'approved'` and records an
     * `approval_granted` trace entry on the associated task. This unblocks
     * the agent that was waiting at the approval gate.
     *
     * @param {string} approvalId       - Approval entry ID.
     * @param {string} reviewedBy       - Identity of the reviewer granting
     *                                    approval (username or role string).
     *                                    Stored on the approval document and
     *                                    in the trace entry.
     * @param {string} [reviewNote='']  - Optional free-text note attached to the
     *                                    approval decision. Useful for audit trails.
     * @returns {Promise<object>} Updated approval entry with
     *                            `status: 'approved'`, `reviewedBy`, and
     *                            `reviewNote` set.
     * @throws {Error} If the approval entry is not found.
     * @throws {Error} If the approval is not in 'pending' state (i.e. it has
     *                 already been approved or rejected).
     */
    async a2aApproveTask(approvalId, reviewedBy, reviewNote = '', metadata = {}) {
        return this._orchestrator.approveTask(approvalId, reviewedBy, reviewNote, metadata);
    }

    /**
     * Rejects a pending task, stopping its execution.
     *
     * Updates the approval entry to `status: 'rejected'` and records an
     * `approval_rejected` trace entry on the associated task. The agent that was
     * waiting at the approval gate will receive the rejection and handle it
     * according to its logic (typically marking the task as failed).
     *
     * @param {string} approvalId       - Approval entry ID.
     * @param {string} reviewedBy       - Identity of the reviewer rejecting the
     *                                    task. Stored on the approval document and
     *                                    in the trace entry.
     * @param {string} [reviewNote='']  - Optional free-text note attached to the
     *                                    rejection decision.
     * @returns {Promise<object>} Updated approval entry with
     *                            `status: 'rejected'`, `reviewedBy`, and
     *                            `reviewNote` set.
     * @throws {Error} If the approval entry is not found.
     * @throws {Error} If the approval is not in 'pending' state.
     */
    async a2aRejectTask(approvalId, reviewedBy, reviewNote = '', metadata = {}) {
        return this._orchestrator.rejectTask(approvalId, reviewedBy, reviewNote, metadata);
    }

    // ─── 15. A2A — authorization ──────────────────────────────────────────────

    /**
     * Loads permissions and roles into the authorization repository.
     *
     * This operation is always additive: existing entries are updated with the
     * provided values and new entries are created. No existing entries are deleted.
     * This means it is safe to call repeatedly (e.g. on startup from a YAML config
     * file) without risking data loss from partial updates.
     *
     * @param {object}   config
     * @param {object[]} [config.permissions=[]] - Permission definitions to load.
     *                                             Each entry: { name, extends?,
     *                                             tools?, skills? }. See
     *                                             a2aAddPermission() for field
     *                                             semantics.
     * @param {object[]} [config.roles=[]]       - Role definitions to load.
     *                                             Each entry: { name, extends?,
     *                                             permissions? }. See a2aAddRole()
     *                                             for field semantics.
     * @returns {Promise<{ loaded: true, permissions: number, roles: number }>}
     *   How many entries were merged — never the service itself (it would
     *   serialize its repository, MongoDB connection string included).
     */
    async a2aLoadAuthorization(config = {}, metadata = {}) {
        this._requireAccessAdmin(metadata);
        await this._authorizationService.load(config, metadata);
        return {
            loaded: true,
            permissions: Array.isArray(config.permissions) ? config.permissions.length : 0,
            roles: Array.isArray(config.roles) ? config.roles.length : 0,
        };
    }

    /**
     * Creates a new role in the authorization repository.
     *
     * Roles aggregate permissions and support inheritance via `extends`.
     * When checking access (isToolAllowed, isSkillAllowed, etc.), the effective
     * permission set is the union of all permissions directly assigned to the role
     * and all permissions inherited transitively through the `extends` chain.
     *
     * @param {string}   name
     * @param {object}   [opts]
     * @param {string[]} [opts.extends=[]]     - Role names this role inherits from.
     *                                           Permissions granted to parent roles
     *                                           are included when evaluating access
     *                                           for this role.
     * @param {string[]} [opts.permissions=[]] - Permission names directly assigned
     *                                           to this role. Each must already
     *                                           exist in the repository.
     * @returns {Promise<object>} Created role document.
     * @throws {Error} If a role with this name already exists.
     */
    async a2aAddRole(name, { extends: extendsArr = [], permissions = [] } = {}, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.createRole(name, { extends: extendsArr, permissions }, metadata);
    }

    /**
     * Returns a role by name, including its resolved inherited permissions.
     *
     * @param {string} roleName - Role name.
     * @returns {Promise<object>} Role document.
     */
    async a2aGetRole(roleName, metadata = {}) {
        return this._authorizationService.getRole(roleName, metadata);
    }

    /**
     * Returns all registered roles.
     *
     * @returns {Promise<object[]>}
     */
    async a2aListRoles(metadata = {}) {
        return this._authorizationService.listRoles(metadata);
    }

    /**
     * Offset-based search over roles for admin/UI use.
     *
     * @param {object}   [filter]
     * @param {string}   [filter.name]        - Partial, case-insensitive match on role name.
     * @param {string}   [filter.permission]  - Partial match on a permission name granted by the role.
     * @param {number}   [filter.limit=20]    - Maximum number of results to return.
     * @param {number}   [filter.offset=0]    - Number of results to skip.
     * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchRoles(filter = {}, metadata = {}) {
        return this._authorizationService.searchRoles(filter, metadata);
    }

    /**
     * Updates an existing role definition.
     *
     * @param {object} roleDef - Role definition with updated values. Must include `name`.
     * @returns {Promise<object>} Updated role document.
     */
    async a2aUpdateRole(roleDef, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.updateRole(roleDef, metadata);
    }

    /**
     * Deletes a role by name.
     *
     * @param {string} roleName - Role name to delete.
     * @returns {Promise<void>}
     */
    async a2aDeleteRole(roleName, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.deleteRole(roleName, metadata);
    }

    /**
     * Creates a new permission in the authorization repository.
     *
     * Permissions are the atomic units of access control. They grant access to
     * specific tools (MCP) and/or skills (A2A). Permissions also support
     * inheritance via `extends` — the effective set of tools and skills is the
     * union of all directly listed entries and those inherited transitively.
     *
     * @param {string}   name
     * @param {object}   [opts]
     * @param {string[]} [opts.extends=[]] - Permission names this permission
     *                                       inherits from. The effective tool and
     *                                       skill lists include all entries from
     *                                       ancestor permissions.
     * @param {string[]} [opts.tools=[]]   - MCP tool names granted by this
     *                                       permission. Matched against the tool
     *                                       name passed to a2aIsToolAllowed() /
     *                                       a2aCallTool().
     * @param {string[]} [opts.skills=[]]  - Skill names granted by this permission.
     *                                       Format: '{agentName}__{skillId}'.
     *                                       Matched against the skill name passed
     *                                       to a2aIsSkillAllowed() / a2aSendTask().
     * @returns {Promise<object>} Created permission document.
     * @throws {Error} If a permission with this name already exists.
     */
    async a2aAddPermission(name, { extends: extendsArr, tools, skills, resources, prompts, methods, models, connections } = {}, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.createPermission(name, { extends: extendsArr, tools, skills, resources, prompts, methods, models, connections }, metadata);
    }

    /**
     * Returns a permission by name, including its resolved inherited tools and skills.
     *
     * @param {string} permissionName - Permission name.
     * @returns {Promise<object>} Permission document.
     */
    async a2aGetPermission(permissionName, metadata = {}) {
        return this._authorizationService.getPermission(permissionName, metadata);
    }

    /**
     * Returns all registered permissions.
     *
     * @returns {Promise<object[]>}
     */
    async a2aListPermissions(metadata = {}) {
        return this._authorizationService.listPermissions(metadata);
    }

    /**
     * Offset-based search over permissions for admin/UI use.
     *
     * @param {object}   [filter]
     * @param {string}   [filter.name]        - Partial, case-insensitive match on permission name.
     * @param {string}   [filter.tool]        - Partial match on a tool name granted by the permission.
     * @param {string}   [filter.skill]       - Partial match on a skill name granted by the permission.
     * @param {number}   [filter.limit=20]    - Maximum number of results to return.
     * @param {number}   [filter.offset=0]    - Number of results to skip.
     * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchPermissions(filter = {}, metadata = {}) {
        return this._authorizationService.searchPermissions(filter, metadata);
    }

    /**
     * Updates an existing permission definition.
     *
     * @param {object} permDef - Permission definition with updated values. Must include `name`.
     * @returns {Promise<object>} Updated permission document.
     */
    async a2aUpdatePermission(permDef, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.updatePermission(permDef, metadata);
    }

    /**
     * Deletes a permission by name.
     *
     * @param {string} permissionName - Permission name to delete.
     * @returns {Promise<void>}
     */
    async a2aDeletePermission(permissionName, metadata = {}) {
        this._requireAccessAdmin(metadata);
        return this._authorizationService.deletePermission(permissionName, metadata);
    }

    /**
     * Returns true if the given tool is permitted for the given role.
     *
     * Resolves the full permission set for the role (including transitively
     * inherited permissions) and checks whether `toolName` appears in any of
     * the granted tool lists. There is no bypass role — an unknown or missing
     * role (including a literal '*') is denied like any other unregistered role.
     *
     * @param {string} toolName - Tool name (with prefix if applicable).
     * @param {object} metadata - Metadata.
     * @param {string[]} metadata.origin.roles - Caller roles.
     * @returns {Promise<boolean>}
     */
    async a2aIsToolAllowed(toolName, metadata = {}) {
        const roles = metadata?.origin?.roles;
        return this._authorizationService.isToolAllowed(toolName, roles, metadata);
    }

    /**
     * Returns true if the given skill is permitted for the given roles.
     *
     * Resolves the full permission set for the roles (including transitively
     * inherited permissions) and checks whether `skillName` appears in any of
     * the granted skill lists.
     *
     * @param {string} skillName - Skill name in format '{agentName}__{skillId}'.
     * @param {object} metadata - Metadata.
     * @param {string[]} metadata.origin.roles - Caller roles.
     * @returns {Promise<boolean>}
     */
    async a2aIsSkillAllowed(skillName, metadata = {}) {
        const roles = metadata?.origin?.roles;
        return this._authorizationService.isSkillAllowed(skillName, roles, metadata);
    }

    /**
     * Returns all tool names accessible to the given role, sorted alphabetically.
     * Includes tools granted directly and through inherited permissions.
     *
     * @param {string|string[]|object} roleOrMetadata - Role name(s) to resolve
     *   (e.g. the `{roleName}` of GET /a2a/authorization/roles/{roleName}/…), or —
     *   legacy form — the caller metadata, resolving the caller's own roles.
     * @param {object} [metadata] - Metadata when a role is given.
     * @returns {Promise<string[]>}
     */
    async a2aListToolsForRole(roleOrMetadata, metadata = {}) {
        const { roles, meta } = this._rolesForGrantListing(roleOrMetadata, metadata);
        return this._authorizationService.listToolsForRole(roles, meta);
    }

    /**
     * Returns all skill names accessible to the given role, sorted alphabetically.
     * Includes skills granted directly and through inherited permissions.
     *
     * @param {string|string[]|object} roleOrMetadata - Role name(s) to resolve
     *   (e.g. the `{roleName}` of GET /a2a/authorization/roles/{roleName}/…), or —
     *   legacy form — the caller metadata, resolving the caller's own roles.
     * @param {object} [metadata] - Metadata when a role is given.
     * @returns {Promise<string[]>}
     */
    async a2aListSkillsForRole(roleOrMetadata, metadata = {}) {
        const { roles, meta } = this._rolesForGrantListing(roleOrMetadata, metadata);
        return this._authorizationService.listSkillsForRole(roles, meta);
    }

    /**
     * Returns all resource names accessible to the given role, sorted alphabetically.
     * Includes resources granted directly and through inherited permissions.
     *
     * @param {string|string[]|object} roleOrMetadata - Role name(s) to resolve
     *   (e.g. the `{roleName}` of GET /a2a/authorization/roles/{roleName}/…), or —
     *   legacy form — the caller metadata, resolving the caller's own roles.
     * @param {object} [metadata] - Metadata when a role is given.
     * @returns {Promise<string[]>}
     */
    async a2aListResourcesForRole(roleOrMetadata, metadata = {}) {
        const { roles, meta } = this._rolesForGrantListing(roleOrMetadata, metadata);
        return this._authorizationService.listResourcesForRole(roles, meta);
    }

    /**
     * Returns all prompt names accessible to the given role, sorted alphabetically.
     * Includes prompts granted directly and through inherited permissions.
     *
     * @param {string|string[]|object} roleOrMetadata - Role name(s) to resolve
     *   (e.g. the `{roleName}` of GET /a2a/authorization/roles/{roleName}/…), or —
     *   legacy form — the caller metadata, resolving the caller's own roles.
     * @param {object} [metadata] - Metadata when a role is given.
     * @returns {Promise<string[]>}
     */
    async a2aListPromptsForRole(roleOrMetadata, metadata = {}) {
        const { roles, meta } = this._rolesForGrantListing(roleOrMetadata, metadata);
        return this._authorizationService.listPromptsForRole(roles, meta);
    }

    /**
     * What a permission or a role can be made of: for each kind, patterns, then existing names (tools by
     * their registered name), then what the edited one already has. A kind that can't be read comes with
     * its saved values and is listed in `unavailable`, instead of failing the others.
     *
     * @param {object} [opts]
     * @param {string} [opts.permission] - The permission being edited: its values are kept, and it can't extend itself.
     * @param {string} [opts.role]       - The role being edited: it can't extend itself.
     * @param {boolean} [opts.patterns=true] - false: names only.
     * @returns {Promise<object>} `{ tools, skills, models, connections, resources, prompts, permissions, roles, unavailable }`
     */
    async a2aListGrantOptions({ permission, role, patterns = true } = {}, metadata = {}) {
        this._requireAccessAdmin(metadata);
        const domains = await this._resolveDomains(metadata);
        const kinds = ['tools', 'skills', 'models', 'connections', 'resources', 'prompts'];
        const [saved, permissions, roles, ...found] = await Promise.all([
            permission ? this._authorizationService.getPermission(permission, metadata) : null,
            this._authorizationService.listPermissions(metadata),
            this._authorizationService.listRoles(metadata),
            ...kinds.map(kind => this._catalog(kind, domains, metadata).then(items => items.map(i => i.name)).catch(err => {
                closeLog.warn(`Grant options: ${err.message}`, { err });
                return null;
            })),
        ]);
        const names = (page, except) => page.records.map(r => r.name).filter(n => n !== except).sort();
        return {
            ...Object.fromEntries(kinds.map((kind, i) => [kind, grantOptions(kind, found[i] ?? [], saved?.[kind] ?? [], { patterns })])),
            permissions: names(permissions, permission),
            roles: names(roles, role),
            unavailable: kinds.filter((_, i) => !found[i]),
        };
    }

    /** @private Everything that exists of a kind of grant, by the name grants use: { name, description, connection }[]. Not the caller's view: nothing is filtered by role. Tools come without description: see _describeTools(). */
    async _catalog(kind, domains, metadata) {
        const all = { limit: 100000, view: 'simple', domains };
        const item = (name, description, annotations) => ({ name, description: description || null, connection: annotations?.connection ?? null });
        const inUse = doc => doc.annotations?.enabled !== false;
        switch (kind) {
            case 'tools':       return (await this._mcpGateway.listToolNames({ domains }, metadata)).map(name => item(name));
            case 'skills':      return (await this._agentGateway.searchSkills(all, metadata)).items.map(({ agentName, skill }) => item(`${agentName}__${skill.id ?? skill.name}`, skill.description));
            case 'models':      return (await this._orchestrator.llmListAllModels(domains)).map(m => item(m.id, m.adapterId));
            case 'connections': return (await this._mcpGateway.listConnectionNames(metadata)).map(name => item(name));
            case 'resources':   return (await this._mcpGateway.searchResources(all)).resources.filter(inUse).map(r => item(r.uri, r.description ?? r.name, r.annotations));
            case 'prompts':     return (await this._mcpGateway.searchPrompts(all)).prompts.filter(inUse).map(p => item(p.name, p.description, p.annotations));
            default:            throw new Error(`unknown kind "${kind}"`);
        }
    }

    /** Whether a role covers a name, and through which grant (see AuthorizationService.checkGrant). */
    async a2aCheckGrant({ role, kind, name } = {}, metadata = {}) {
        return this._authorizationService.checkGrant(role, kind, name);
    }

    /**
     * Everything one or more roles grant, resolved through their permissions and extends chains.
     *
     * @param {string|string[]|object} roleOrMetadata - Role name(s), or metadata with origin.roles.
     * @returns {Promise<{ tools: string[], skills: string[], resources: string[], prompts: string[], methods: string[], models: string[], connections: string[] }>}
     */
    async a2aListGrantsForRole(roleOrMetadata, metadata = {}) {
        const { roles, meta } = this._rolesForGrantListing(roleOrMetadata, metadata);
        return this._authorizationService.listGrantsForRole(roles, meta);
    }

    /**
     * Roles for the a2aList*ForRole methods: an explicit role name / list wins;
     * an object first argument is the legacy call with only the caller
     * metadata, whose own roles are resolved.
     */
    _rolesForGrantListing(roleOrMetadata, metadata = {}) {
        if (typeof roleOrMetadata === 'string' || Array.isArray(roleOrMetadata)) {
            return { roles: roleOrMetadata, meta: metadata };
        }
        const meta = roleOrMetadata ?? metadata ?? {};
        return { roles: meta?.origin?.roles, meta };
    }

    // ─── 16. A2A — conversations ──────────────────────────────────────────────

    /**
     * Creates a new conversation record.
     *
     * @param {string} username  - Username of the conversation owner.
     * @param {string} agentName - Agent name associated with the conversation.
     * @param {string} skill     - Skill ID being used in the conversation.
     * @param {string} [code]    - Optional external reference code for cross-system correlation.
     * @returns {Promise<object>} Created conversation document.
     */
    async a2aCreateConversation(username, agentName, skill, code, metadata = {}) {
        return this._conversationService.create(username, agentName, skill, code, metadata);
    }

    /**
     * Returns a conversation by its internal ID.
     *
     * @param {string} id - Conversation ID.
     * @returns {Promise<object>} Conversation document.
     */
    async a2aGetConversation(id, metadata = {}) {
        return this._conversationService.get(id, metadata);
    }

    /**
     * Returns a conversation by its external reference code.
     * Useful for looking up conversations by IDs from external systems.
     *
     * @param {string} code - External reference code.
     * @returns {Promise<object>} Conversation document.
     */
    async a2aGetConversationByCode(code, metadata = {}) {
        return this._conversationService.getByCode(code, metadata);
    }

    /**
     * Inserts a new exchange (message turn) into a conversation.
     * An exchange represents a single user/agent message pair within the conversation history.
     *
     * @param {object} exchange - Exchange object to insert.
     * @returns {Promise<object>} Inserted exchange document.
     */
    async a2aInsertExchange(exchange, metadata = {}) {
        return this._conversationService.insertExchange(exchange, metadata);
    }

    /**
     * Returns an exchange by its ID.
     *
     * @param {string} exchangeId - Exchange ID.
     * @returns {Promise<object>} Exchange document.
     */
    async a2aGetExchange(exchangeId, metadata = {}) {
        return this._conversationService.getExchange(exchangeId, metadata);
    }

    /**
     * Updates an exchange by ID using a Mongo-like patch object.
     *
     * @param {string} exchangeId - Exchange ID.
     * @param {object} patch - Patch document ({$set, $unset, ...}).
     * @returns {Promise<object>} Updated exchange document.
     */
    async a2aUpdateExchange(exchangeId, patch, metadata = {}) {
        return this._conversationService.updateExchange(exchangeId, patch, metadata);
    }

    /**
     * Soft-deletes an exchange by ID — marks it `removed: true` with `removedAt`/`removedBy`
     * audit fields instead of physically deleting the document.
     *
     * @param {string} exchangeId - Exchange ID.
     * @param {object} metadata - Metadata. `removedBy` is taken from `metadata.origin.username`.
     * @returns {Promise<object>} Updated exchange document.
     */
    async a2aRemoveExchange(exchangeId, metadata = {}) {
        return this._conversationService.removeExchange(exchangeId, metadata);
    }

    /**
     * Soft-deletes a conversation by ID and cascades the removal to all of its exchanges
     * that are not already marked as removed.
     *
     * @param {string} id - Conversation ID.
     * @param {object} metadata - Metadata. `removedBy` is taken from `metadata.origin.username`.
     * @returns {Promise<object>} Updated conversation document (including its exchanges).
     */
    async a2aRemoveConversation(id, metadata = {}) {
        return this._conversationService.removeConversation(id, metadata);
    }

    /**
     * Searches conversations, paginated and optionally filtered by `code` using SQL LIKE-style
     * wildcards (a `%` allowed at the start and/or end of the pattern; no wildcard means an exact
     * match). Results are sorted by `lastModifiedAt` descending (most recently modified first) —
     * `lastModifiedAt` is stamped on the conversation whenever one of its exchanges is inserted,
     * updated or removed.
     *
     * @param {object} [filter]
     * @param {string} [filter.code]   - LIKE pattern for the conversation's external code, e.g. '%abc%', 'abc%', '%abc'.
     * @param {number} [filter.limit=20]
     * @param {number} [filter.offset=0]
     * @returns {Promise<{ conversations: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchConversations(filter = {}, metadata = {}) {
        return this._conversationService.searchConversations(filter, metadata);
    }

    /**
     * Lists the exchanges of a single conversation, paginated and ordered by exchange date.
     *
     * @param {object} filter
     * @param {string} filter.conversationId - Conversation ID (required).
     * @param {'asc'|'desc'} [filter.order='asc'] - Sort direction by exchange date.
     * @param {number} [filter.limit=20]
     * @param {number} [filter.offset=0]
     * @returns {Promise<{ exchanges: object[], total: number, limit: number, offset: number }>}
     */
    async a2aSearchExchanges(filter = {}, metadata = {}) {
        return this._conversationService.searchExchanges(filter, metadata);
    }

    // ─── 16.1 A2A — conversations — exchange trace ─────────────────────────────

    /**
     * Saves (upserts) the trace of a single exchange. Calling this again for the
     * same `exchangeId` overwrites the stored trace instead of creating a duplicate.
     *
     * @param {object} entity
     * @param {string} entity.exchangeId        - Exchange ID (required).
     * @param {string} [entity.conversationId]
     * @param {string} [entity.taskId]
     * @param {object} entity.trace             - Arbitrary, complex JSON trace object.
     * @returns {Promise<object>} Saved exchange trace document.
     */
    async a2aSaveExchangeTrace(entity, metadata = {}) {
        return this._exchangeTraceService.save(entity, metadata);
    }

    /**
     * Returns the trace of a single exchange.
     *
     * @param {string} exchangeId - Exchange ID.
     * @returns {Promise<object|null>} Exchange trace document, or null if none was saved.
     */
    async a2aGetExchangeTrace(exchangeId, metadata = {}) {
        return this._exchangeTraceService.get(exchangeId, metadata);
    }

    /**
     * Lists the exchange traces of a conversation.
     *
     * @param {string} conversationId - Conversation ID.
     * @returns {Promise<object[]>}
     */
    async a2aListExchangeTracesByConversationId(conversationId, metadata = {}) {
        return this._exchangeTraceService.listByConversationId(conversationId, metadata);
    }

    /**
     * Lists the exchange traces delegated under a given task.
     *
     * @param {string} taskId - Task ID.
     * @returns {Promise<object[]>}
     */
    async a2aListExchangeTracesByTaskId(taskId, metadata = {}) {
        return this._exchangeTraceService.listByTaskId(taskId, metadata);
    }

    /**
     * Removes the trace of a single exchange.
     *
     * @param {string} exchangeId - Exchange ID.
     * @returns {Promise<object>} Removed exchange trace document.
     */
    async a2aRemoveExchangeTrace(exchangeId, metadata = {}) {
        return this._exchangeTraceService.remove(exchangeId, metadata);
    }

    /**
     * Registers an LLM adapter (open/closed extension point — see LlmProvider).
     * Lets a provider live in its own package/repo and be wired in at build
     * time (e.g. from an entrypoint.js) instead of being hardcoded in
     * AiGatewayBuilder.js. Adapters must implement `get id()` and
     * `async send(apiKey, request)`; see application/core/LlmProvider.js.
     *
     * @param {object} adapter - Adapter instance.
     * @returns {this} The AiGateway instance, for method chaining.
     */
    llmRegisterAdapter(adapter) {
        this._orchestrator.registerLlmAdapter(adapter);
        return this;
    }

    /**
     * @param {object} request
     * @param {object} [metadata={}]
     * @param {object} [opts={}]
     * @param {boolean} [opts.debug=false] - Ask for the Secure Data debug view (request as received /
     *   as sent to the provider, raw / restored response). Only honoured when
     *   security.dataProtectionDebug is on (and the caller has a dataProtectionAdminRoles role, if
     *   set); otherwise the response carries `secureDataDebug: { available: false }`. Either way
     *   it carries `cost: { costUsd, costMicroUsd, costNanoUsd, priceVersion }` (costUsd null when unpriced) and
     *   `accumulated` (running totals of the caller and of the API key used, this call included).
     */
    async llmCall(request, metadata = {}, { debug = false, route, cache, served } = {}) {
        request = await this._applyPrompt(request);
        this._checkMemory(request);
        // route: the entry API (e.g. anthropic.messages), for spans/metrics/usage records — set by inbound adapters, never by clients.
        // cache: { mode: use|bypass|refresh } in, { status } out (X-Gateway-Cache) — response cache, when configured.
        // served: {} in, { model, provider, requestedModel, fallbackFrom, downgradedFrom } out (X-Gateway-Model) — the model that answered.
        const opts = { ...(route ? { route } : {}), ...(cache ? { cache } : {}), ...(served ? { served } : {}) };
        if (!debug) return this._orchestrator.llmCall(request, metadata, opts);
        if (this._secureDataPolicyService?.debugAllowed(metadata)) {
            const response = await this._orchestrator.llmCall(request, metadata, { ...opts, debug: true });
            return { ...response, accumulated: await this._accumulated(metadata) };
        }
        // The cost is not sensitive: debug always carries it, even without the Secure Data view.
        const response = await this._orchestrator.llmCall(request, metadata, { ...opts, withCost: true });
        return {
            ...response,
            accumulated: await this._accumulated(metadata),
            secureDataDebug: { available: false, reason: 'Debug disabled: set security.dataProtectionDebug: true (and a dataProtectionAdminRoles role, if configured)' },
        };
    }

    /**
     * Running cost of the caller (the user the API key belongs to) and of the credential used,
     * this call included — the `accumulated` of a debug llmCall(). null without usage records,
     * without an identity, or if they can't be read (a debug extra never fails the call).
     */
    async _accumulated(metadata) {
        if (!this._usageService) return null;
        try {
            return await this._usageService.accumulated({ username: metadata?.origin?.username, credentialId: metadata?.origin?.credentialId ?? null });
        } catch (err) {
            closeLog.warn(`could not read the accumulated usage for the debug response: ${err.message}`);
            return null;
        }
    }

    /**
     * Streaming llmCall(): same request, same protection (Secure Data, API key
     * per user/Tenant, circuit breaker, rate limit), reply yielded as it is
     * generated. Used by the OpenAI-compatible endpoint with `stream: true`.
     * Rejections (BLOCK, filter down, missing key, rate limit…) throw before
     * the first event.
     *
     * @param {object} request - Same as llmCall().
     * @param {object} [metadata={}]
     * @returns {Promise<AsyncGenerator<{ type: 'text', text: string } | { type: 'tool_call_delta', index: number, id?: string, name?: string, arguments: string } | { type: 'done', response: object }>>}
     */
    async llmStream(request, metadata = {}, { route, cache, served } = {}) {
        request = await this._applyPrompt(request);
        this._checkMemory(request);
        return this._orchestrator.llmStream(request, metadata, { ...(route ? { route } : {}), ...(cache ? { cache } : {}), ...(served ? { served } : {}) });
    }

    /**
     * Embeddings (POST /v1/embeddings): same protection as llmCall() — rate limits,
     * budgets, Secure Data on the input texts, per-user/Tenant key, retries, usage record.
     * @param {{ llm: { id, model }, input: string[], dimensions?, encodingFormat? }} request
     * @returns {Promise<{ data: { index, embedding }[], usage, latency }>}
     */
    async llmEmbed(request, metadata = {}, { route } = {}) {
        return this._orchestrator.llmEmbed(request, metadata, route ? { route } : undefined);
    }

    /**
     * Image generation (POST /v1/images/generations): rate limits, budgets, Secure Data on
     * the prompt, per-user/Tenant key, retries, cost (price.perImage or tokens), usage record.
     */
    /**
     * Text-to-speech (POST /v1/audio/speech): rate limits, budgets, Secure Data and guardrails on
     * the text, per-user/Tenant key, retries, cost (price.perMillionCharacters or tokens), usage record.
     * @returns {Promise<{ buffer: Buffer, contentType: string, usage, latency }>}
     */
    async llmSpeak(request, metadata = {}) {
        return this._orchestrator.llmSpeak(request, metadata);
    }

    async llmGenerateImage(request, metadata = {}) {
        return this._orchestrator.llmGenerateImage(request, metadata);
    }

    // ─── Secure Data policy (runtime-editable) ─

    /**
     * The gateway's default Secure Data assignment (the configuration version
     * used by calls without a Tenant, or whose Tenant has none) and its policy.
     * @returns {Promise<{ source, enabled, configuration, version, policy, policyYaml, templateYaml, updatedAt, updatedBy, selfTest }>}
     */
    async secureDataGetPolicy(metadata = {}) {
        const service = this._requireSecureData();
        await service.refresh();
        const state = await service.get();
        // YAML views for editors (same shape as a policy in security.dataProtection).
        return { ...state, policyYaml: PolicyYaml.stringify(state.policy), templateYaml: PolicyYaml.templateYaml() };
    }

    /**
     * Accepts the policy either as an object or as `{ policyYaml: "<yaml text>" }`
     * (what the management UI's YAML editor sends). @private
     */
    _policyFrom(input) {
        if (input && typeof input.policyYaml === 'string') return PolicyYaml.parse(input.policyYaml);
        return input;
    }

    /**
     * Changes the default assignment: `{ configuration, version }`, `{ enabled: false }`,
     * or — former API, still used by the UI editor — a whole policy (`policy` / `policyYaml`),
     * published as the next version of configuration `default` and assigned.
     * Takes effect without redeploying (this replica now, the others on their next refresh).
     *
     * @throws 400 INVALID_SECURE_DATA_POLICY; 403 SECURE_DATA_POLICY_FORBIDDEN; 404; 409 SECURE_DATA_TESTS_FAILING /
     *   SECURE_DATA_VERSION_RETIRED — the current assignment stays.
     */
    async secureDataSetPolicy(input, metadata = {}) {
        await this._requireSecureData().set(this._policyFrom(input), metadata);
        return this.secureDataGetPolicy(metadata);
    }

    /** Removes the default assignment saved through the API — back to the one in config. */
    async secureDataResetPolicy(metadata = {}) {
        await this._requireSecureData().reset(metadata);
        return this.secureDataGetPolicy(metadata);
    }

    /**
     * Test tool: shows what Secure Data does to a text without calling any LLM
     * (no traces, no metrics, nothing persisted). Policy tested, in order:
     * `policy`/`policyYaml` (unsaved, validated — 400 if invalid), `configuration` +
     * `version` (a published one, or `'draft'`), or the one this caller's calls use.
     *
     * @param {object} input - { text } or { messages }, optional { llmResponse } and the policy selectors above.
     * @returns {Promise<object>} See SecureDataGuard.preview().
     */
    async secureDataPreview(input = {}, metadata = {}) {
        const service = this._requireSecureData();
        if (!this._secureDataGuard) throw new Error('Secure Data not configured');
        const { policy: policyObject, policyYaml, configuration, version, ...rest } = input;
        const policy = typeof policyYaml === 'string' && policyYaml.trim() ? PolicyYaml.parse(policyYaml) : policyObject;
        let runtime;
        if (policy) runtime = service.buildRuntime(policy);
        else if (configuration && version === 'draft') {
            const draft = await service.configurations.getDraft(configuration);
            if (!draft) throw Object.assign(new Error(`Configuration "${configuration}" has no draft`), { httpStatus: 404, code: 'SECURE_DATA_DRAFT_NOT_FOUND' });
            runtime = service.buildRuntime(draft.policy);
        } else if (configuration && version) runtime = await service.runtimeFor({ configuration, version });
        else runtime = await service.resolve(metadata);
        const startedAt = Date.now();
        const result = await this._secureDataGuard.preview(rest, runtime);
        // First key, so it's the first thing the result viewer shows. Detection + substitution + restore, no LLM.
        return { durationMs: Date.now() - startedAt, ...result };
    }

    /**
     * Runs Secure Data tests:
     * - `{ configuration, version }` — of that version (`'draft'`: the draft, against the number it
     *   would be published with); a published one's result is stored.
     * - `{ policy | policyYaml, configuration?, version? }` — of an unsaved policy, against the cases
     *   of that configuration version (default: the default assignment's).
     * - `{}` — of the default assignment on this replica (a pass re-enables its LLM calls).
     */
    async secureDataRunSelfTests(input = {}, metadata = {}) {
        const service = this._requireSecureData();
        const draft = typeof input?.policyYaml === 'string' && input.policyYaml.trim() ? PolicyYaml.parse(input.policyYaml) : (input?.policy ?? null);
        if (!draft && input?.configuration && input?.version) return service.configurations.runSelfTests(input.configuration, input.version);
        const target = input?.configuration && input?.version ? { configuration: input.configuration, version: input.version } : null;
        return service.runSelfTests(draft, target);
    }

    // ─── Secure Data configurations and versions ──

    async secureDataListConfigurations(metadata = {}) {
        return this._requireSecureData().configurations.listConfigurations();
    }

    async secureDataGetConfiguration(name, metadata = {}) {
        return this._requireSecureData().configurations.getConfiguration(name);
    }

    /** @param {{ name: string, description?: string }} input */
    async secureDataCreateConfiguration(input = {}, metadata = {}) {
        return this._requireSecureData().configurations.createConfiguration(input, metadata);
    }

    /** @param {{ description?: string }} input - Only the description can change. */
    async secureDataUpdateConfiguration(name, input = {}, metadata = {}) {
        return this._requireSecureData().configurations.updateConfiguration(name, input, metadata);
    }

    async secureDataRemoveConfiguration(name, metadata = {}) {
        await this._requireSecureData().configurations.removeConfiguration(name, metadata);
        return { removed: name };
    }

    /** @returns {Promise<object|null>} The draft (with `policyYaml` and the suggested next number). */
    async secureDataGetDraft(name, metadata = {}) {
        const draft = await this._requireSecureData().configurations.getDraft(name);
        return draft ? { ...draft, policyYaml: PolicyYaml.stringify(draft.policy) } : null;
    }

    /**
     * @param {{ policy?: object, policyYaml?: string, baseVersion?: string, fromVersion?: string }} input -
     *   fromVersion: copy that version (`'latest'`: the newest one, or the starter template when there is none).
     */
    async secureDataSaveDraft(name, input = {}, metadata = {}) {
        const configurations = this._requireSecureData().configurations;
        let policy = typeof input.policyYaml === 'string' ? PolicyYaml.parse(input.policyYaml) : input.policy;
        let fromVersion = input.fromVersion;
        if (fromVersion === 'latest') {
            const versions = await configurations.listVersions(name);
            fromVersion = versions.at(-1)?.version;
            if (!fromVersion) policy = PolicyYaml.parse(PolicyYaml.templateYaml());
        }
        const draft = await configurations.saveDraft(name, { policy, baseVersion: input.baseVersion, fromVersion }, metadata);
        return { ...draft, policyYaml: PolicyYaml.stringify(draft.policy) };
    }

    async secureDataRemoveDraft(name, metadata = {}) {
        await this._requireSecureData().configurations.removeDraft(name, metadata);
        return { removed: `${name}:draft` };
    }

    /** @param {{ version?: string, bump?: 'major'|'minor'|'patch', notes?: string }} input */
    async secureDataPublishVersion(name, input = {}, metadata = {}) {
        return this._withYaml(await this._requireSecureData().configurations.publish(name, input, metadata));
    }

    async secureDataGetVersion(name, version, metadata = {}) {
        return this._withYaml(await this._requireSecureData().configurations.getVersion(name, version));
    }

    /** @param {{ range?: string }} [opts] */
    async secureDataListVersions(name, opts = {}, metadata = {}) {
        return this._requireSecureData().configurations.listVersions(name, opts);
    }

    async secureDataRetireVersion(name, version, metadata = {}) {
        return this._withYaml(await this._requireSecureData().configurations.retire(name, version, metadata));
    }

    /** @param {{ version?: string }} [opts] - Only the cases applying to that version. */
    async secureDataListTests(name, opts = {}, metadata = {}) {
        const tests = await this._requireSecureData().configurations.listTests(name, opts);
        return tests.map(t => ({ ...t, expectYaml: PolicyYaml.stringify(t.expect ?? {}) }));
    }

    /** @param {object} test - A test case; `expect` may come as YAML text in `expectYaml` (the UI's editor). */
    async secureDataCreateTest(name, test = {}, metadata = {}) {
        return this._requireSecureData().configurations.createTest(name, this._testFrom(test), metadata);
    }

    async secureDataUpdateTest(name, id, test = {}, metadata = {}) {
        return this._requireSecureData().configurations.updateTest(name, id, this._testFrom(test), metadata);
    }

    _testFrom({ expectYaml, ...test }) {
        // An explicit `expect` object wins; `expectYaml` is what the UI editor sends.
        if (test.expect === undefined && typeof expectYaml === 'string') test.expect = expectYaml.trim() ? PolicyYaml.parse(expectYaml) : {};
        for (const k of ['description', 'language', 'llmResponse']) if (test[k] === '') delete test[k];
        return test;
    }

    async secureDataRemoveTest(name, id, metadata = {}) {
        await this._requireSecureData().configurations.removeTest(name, id, metadata);
        return { removed: id };
    }

    /** @returns {Promise<{ configuration, version }|null>} null: the Tenant uses the default. */
    async tenantGetDataProtection(tenantId, metadata = {}) {
        return this._requireSecureData().getTenant(tenantId);
    }

    /** @param {{ configuration: string, version: string }|string} ref */
    async tenantSetDataProtection(tenantId, ref, metadata = {}) {
        return this._requireSecureData().assignTenant(tenantId, ref, metadata);
    }

    async tenantClearDataProtection(tenantId, metadata = {}) {
        return this._requireSecureData().clearTenant(tenantId, metadata);
    }

    _requireSecureData() {
        if (!this._secureDataPolicyService) throw new Error('Secure Data policy service not configured');
        return this._secureDataPolicyService;
    }

    // ─── MCP tool transformations ───────────────
    // Configurations with immutable versions; each Tenant may be assigned one (none: no
    // transformation — there is no gateway-wide default). Writes honour
    // security.toolTransformationAdminRoles (403).

    async toolTransformationListConfigurations(metadata = {}) {
        return this._requireToolTransformations().configurations.listConfigurations();
    }

    async toolTransformationGetConfiguration(name, metadata = {}) {
        const configuration = await this._requireToolTransformations().configurations.getConfiguration(name);
        return { ...configuration, draft: this._withDocumentYaml(configuration.draft) };
    }

    /** @param {{ name: string, description?: string }} input */
    async toolTransformationCreateConfiguration(input = {}, metadata = {}) {
        return this._requireToolTransformations().configurations.createConfiguration(input, metadata);
    }

    /** @param {{ description?: string }} input - Only the description can change. */
    async toolTransformationUpdateConfiguration(name, input = {}, metadata = {}) {
        return this._requireToolTransformations().configurations.updateConfiguration(name, input, metadata);
    }

    async toolTransformationRemoveConfiguration(name, metadata = {}) {
        await this._requireToolTransformations().configurations.removeConfiguration(name, metadata);
        return { removed: name };
    }

    /** @returns {Promise<object|null>} The draft (with `documentYaml`, the suggested next number and `warnings`). */
    async toolTransformationGetDraft(name, metadata = {}) {
        return this._withDocumentYaml(await this._requireToolTransformations().configurations.getDraft(name));
    }

    /**
     * @param {{ document?: object, documentYaml?: string, baseVersion?: string, fromVersion?: string }} input -
     *   fromVersion: copy that version (`'latest'`: the newest one, or an empty document when there is none).
     * @throws 400 INVALID_TOOL_TRANSFORMATION — invalid, or incompatible with the registered tools (`details.errors`).
     */
    async toolTransformationSaveDraft(name, input = {}, metadata = {}) {
        const configurations = this._requireToolTransformations().configurations;
        let document = typeof input.documentYaml === 'string' ? ToolTransformationYaml.parse(input.documentYaml) : input.document;
        let fromVersion = input.fromVersion;
        if (fromVersion === 'latest') {
            const versions = await configurations.listVersions(name);
            fromVersion = versions.at(-1)?.version;
            if (!fromVersion && document === undefined) document = ToolTransformationYaml.template();
        }
        const draft = await configurations.saveDraft(name, { document, baseVersion: input.baseVersion, fromVersion }, metadata);
        return this._withDocumentYaml(draft);
    }

    async toolTransformationRemoveDraft(name, metadata = {}) {
        await this._requireToolTransformations().configurations.removeDraft(name, metadata);
        return { removed: `${name}:draft` };
    }

    /** @param {{ version?: string, bump?: 'major'|'minor'|'patch', notes?: string }} input */
    async toolTransformationPublishVersion(name, input = {}, metadata = {}) {
        return this._withDocumentYaml(await this._requireToolTransformations().configurations.publish(name, input, metadata));
    }

    async toolTransformationGetVersion(name, version, metadata = {}) {
        return this._withDocumentYaml(await this._requireToolTransformations().configurations.getVersion(name, version));
    }

    /** @param {{ range?: string }} [opts] */
    async toolTransformationListVersions(name, opts = {}, metadata = {}) {
        return this._requireToolTransformations().configurations.listVersions(name, opts);
    }

    async toolTransformationRetireVersion(name, version, metadata = {}) {
        return this._withDocumentYaml(await this._requireToolTransformations().configurations.retire(name, version, metadata));
    }

    /**
     * Shows what a transformation does to one tool, without calling its MCP server.
     *
     * @param {object} input
     * @param {string} input.tool - Registered (original) tool name.
     * @param {string} [input.configuration] - With `version`, or `draft: true` for its draft.
     * @param {string} [input.version]
     * @param {boolean} [input.draft]
     * @param {object} [input.document] / {string} [input.documentYaml] - An unsaved document instead.
     * @param {object} [input.args]   - Arguments as the LLM would send them → the original tool's.
     * @param {object} [input.result] - A result of the original tool → what the LLM would get.
     * @param {{ status?: number, data?: any }} [input.error] - An error of the original tool → its errorMapping.
     * @returns {Promise<{ original, transformed, visibleName, errors, warnings, args?, result?, error? }>}
     */
    async toolTransformationPreview(input = {}, metadata = {}) {
        const service = this._requireToolTransformations();
        const configurations = service.configurations;
        let runtime;
        let document;
        if (input.document !== undefined || typeof input.documentYaml === 'string') {
            document = typeof input.documentYaml === 'string' ? ToolTransformationYaml.parse(input.documentYaml) : input.document;
            runtime = service.buildRuntime(document);
        } else if (input.configuration && input.draft) {
            const draft = await configurations.getDraft(input.configuration);
            if (!draft) throw Object.assign(new Error(`Configuration "${input.configuration}" has no draft`), { httpStatus: 404, code: 'TOOL_TRANSFORMATION_DRAFT_NOT_FOUND' });
            document = draft.document;
            runtime = service.buildRuntime(document);
        } else if (input.configuration && input.version) {
            runtime = await service.runtimeFor({ configuration: input.configuration, version: input.version });
            document = (await configurations.getVersionRecord({ configuration: input.configuration, version: input.version }))?.document;
        } else {
            throw Object.assign(new Error('Expected { configuration, version }, { configuration, draft: true } or { document | documentYaml }'), { httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        }
        if (!input.tool) throw Object.assign(new Error('`tool` (a registered tool name) is required'), { httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        const original = await this._mcpGateway.getTool(input.tool, metadata);
        if (!original) throw Object.assign(new Error(`Tool "${input.tool}" not found`), { httpStatus: 404, code: 'TOOL_NOT_FOUND' });

        const out = {
            original,
            transformed: runtime.transformTool(original),
            visibleName: runtime.visibleName(original.name),
            ...await configurations.check(document),
        };
        if (input.args !== undefined) out.args = await runtime.mapArgs(original, input.args);
        if (input.result !== undefined) out.result = await runtime.mapResult(original.name, input.result);
        if (input.error !== undefined) out.error = await runtime.mapError(original.name, input.error ?? {});
        return JSON.parse(JSON.stringify(out));
    }

    /**
     * Runs the test cases of a version (`'draft'`: the saved draft, against the number it would
     * be published with). For a published version the result is stored with it.
     * @returns {Promise<{ status: 'passed'|'failed'|'none', total, passed, failed, results }>}
     */
    async toolTransformationRunSelfTests(name, version, metadata = {}) {
        return this._requireToolTransformations().configurations.runSelfTests(name, version);
    }

    /**
     * Runs test cases on an unsaved document (the console's editor) — the cases of
     * `configuration@version` (the number the draft would get), nothing stored.
     * @param {{ document?: object, documentYaml?: string, configuration: string, version: string }} input
     */
    async toolTransformationRunSelfTestsOfContent(input = {}, metadata = {}) {
        const document = typeof input.documentYaml === 'string' ? ToolTransformationYaml.parse(input.documentYaml) : input.document;
        if (!document) throw Object.assign(new Error('Expected `document` or `documentYaml`'), { httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        const configurations = this._requireToolTransformations().configurations;
        await configurations.assertCompatible(document);
        return configurations.runSelfTestsOfContent(document, { configuration: input.configuration, version: input.version });
    }

    /**
     * Test cases of a configuration (with `version`, only those whose range includes it), each
     * with `caseYaml`: its args, result, error and expect as YAML (the console's editor).
     */
    async toolTransformationListTests(name, opts = {}, metadata = {}) {
        const tests = await this._requireToolTransformations().configurations.listTests(name, opts);
        return tests.map(t => ({ ...t, caseYaml: ToolTransformationYaml.stringify(this._caseOf(t)) }));
    }

    /**
     * @param {object} test - { name, description?, versions?, tool, args?, result?, error?, expect }; args, result,
     *   error and expect may come together as YAML text in `caseYaml`.
     * @returns {Promise<{ test, results }>} `results`: how it does on each published version its range includes.
     * @throws 400 INVALID_TOOL_TRANSFORMATION; 409 TOOL_TRANSFORMATION_TEST_NAME_TAKEN / TOOL_TRANSFORMATION_TEST_FAILS_ON_ASSIGNED
     */
    async toolTransformationCreateTest(name, test = {}, metadata = {}) {
        return this._requireToolTransformations().configurations.createTest(name, this._toolTransformationTestFrom(test), metadata);
    }

    async toolTransformationUpdateTest(name, id, test = {}, metadata = {}) {
        return this._requireToolTransformations().configurations.updateTest(name, id, this._toolTransformationTestFrom(test), metadata);
    }

    async toolTransformationRemoveTest(name, id, metadata = {}) {
        await this._requireToolTransformations().configurations.removeTest(name, id, metadata);
        return { removed: id };
    }

    _caseOf(test) {
        const out = {};
        for (const k of ['args', 'result', 'error', 'expect']) if (test[k] !== undefined) out[k] = test[k];
        return out;
    }

    _toolTransformationTestFrom({ caseYaml, ...test }) {
        if (typeof caseYaml === 'string') Object.assign(test, ToolTransformationYaml.parseCase(caseYaml));
        if (test.description === '') delete test.description;
        return test;
    }

    /** @returns {Promise<{ configuration, version }|null>} The Tenant's assignment (null: no transformation). */
    async tenantGetToolTransformation(tenantId, metadata = {}) {
        return this._requireToolTransformations().getTenant(tenantId);
    }

    /** @param {{ configuration: string, version: string }|string} ref */
    async tenantSetToolTransformation(tenantId, ref, metadata = {}) {
        return this._requireToolTransformations().assignTenant(tenantId, ref, metadata);
    }

    async tenantClearToolTransformation(tenantId, metadata = {}) {
        return this._requireToolTransformations().clearTenant(tenantId, metadata);
    }

    _requireToolTransformations() {
        if (!this.toolTransformations) throw Object.assign(new Error('MCP tool transformations are not configured'), { httpStatus: 404, code: 'TOOL_TRANSFORMATIONS_NOT_CONFIGURED' });
        return this.toolTransformations;
    }

    _withDocumentYaml(record) {
        return record?.document ? { ...record, documentYaml: ToolTransformationYaml.stringify(record.document) } : record;
    }

    _withYaml(record) {
        return record?.policy ? { ...record, policyYaml: PolicyYaml.stringify(record.policy) } : record;
    }

    /**
     * Lists all registered LLM providers (adapters) with their descriptor cards.
     * Filtered by the caller's Tenant.domains, if any (see TenantDomainResolver).
     *
     * @returns {Promise<object[]>} Array of card documents — see llmGetCard().
     */
    async llmListProviders(metadata = {}) {
        const domains = await this._resolveDomains(metadata);
        return this._orchestrator.llmListProviders(domains);
    }

    /**
     * Returns the descriptor card for a single LLM provider (adapter).
     *
     * The card is authored as a YAML file colocated with the adapter
     * (`<AdapterName>.card.yaml`) and describes the provider/model family:
     * name, description, organization, capabilities, associated models, links.
     *
     * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
     * @returns {Promise<object>} Card document.
     * @throws {Error} If the adapter is not registered, or has no card defined.
     */
    async llmGetCard(id, metadata = {}) {
        return this._orchestrator.llmGetCard(id);
    }

    /**
     * Lists the models associated with a single LLM provider (adapter).
     *
     * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
     * @returns {Promise<object[]>} The provider card's `models` array.
     * @throws {Error} If the adapter is not registered, or has no card defined.
     */
    async llmListModels(id, metadata = {}) {
        this._llmModelService?.touch();
        return this._orchestrator.llmListModels(id);
    }

    /**
     * Resolves which LLM serves a model — the OpenAI-compatible endpoint picks
     * the LLM this way instead of from the path. Only models declared in an
     * adapter's card or added through llmSaveModel() resolve, and only those of
     * an LLM visible to the caller's Tenant.domains (see TenantDomainResolver).
     *
     * @param {string} model - e.g. 'claude-sonnet-4-6', or 'OpenRouter/llama-3.3-70b'.
     * @returns {Promise<{ id: string, adapterId: string, providerModel: string }>}
     *   providerModel: the model as the provider expects it (without the `{adapterId}/` prefix).
     * @throws {Error} 404 `model_not_found` — the same error OpenAI returns.
     */
    async llmResolveModel(model, metadata = {}) {
        this._llmModelService?.touch();
        const target = this._orchestrator.llmResolveModel(model, await this._resolveDomains(metadata));
        if (!target) {
            throw Object.assign(new Error(`The model "${model}" does not exist or you do not have access to it.`), { httpStatus: 404, code: 'model_not_found', param: 'model' });
        }
        return target;
    }

    /**
     * Every model of every LLM visible to the caller's Tenant.domains.
     * @returns {Promise<{ id: string, adapterId: string }[]>}
     */
    async llmListAllModels(metadata = {}) {
        this._llmModelService?.touch();
        const models = await this._orchestrator.llmListAllModels(await this._resolveDomains(metadata));
        // A scoped API key only sees the models it may use; with model permissions, only the caller's roles' models.
        const scoped = models.filter(m => CredentialScope.allows(metadata?.origin?.scopes, 'models', m.id));
        const strict = this._mcpGateway?.isStrict?.(metadata) ?? false;
        if (!this._authorizationService || !(strict || await this._authorizationService.hasModelPermissions?.())) return scoped;
        const roles = metadata?.origin?.roles ?? [];
        const allowed = [];
        // One by one: what the roles grant is read for the first model and known for the rest.
        for (const m of scoped) if (await this._authorizationService.isModelAllowed(m.id, roles, metadata, { strict })) allowed.push(m);
        return allowed;
    }

    /**
     * Adds or changes a model of an LLM at runtime (shared by every replica).
     * Restricted to security.llmModelAdminRoles, when set.
     *
     * @param {string} adapterId - e.g. 'Claude'.
     * @param {string} modelId
     * @param {{ name?: string, description?: string, default?: boolean }} [model={}]
     * @returns {Promise<object>} The stored model.
     * @throws {Error} 403; 400 invalid; 404 unknown LLM; 409 card model or model of another LLM
     *   (the message suggests declaring it as "{adapterId}/{modelId}").
     */
    async llmSaveModel(adapterId, modelId, model = {}, metadata = {}) {
        return this._requireLlmModelService().save(adapterId, modelId, model, metadata);
    }

    /**
     * Removes a model added with llmSaveModel(). Card models can't be removed (409).
     * @returns {Promise<object>} The removed model.
     */
    async llmDeleteModel(adapterId, modelId, metadata = {}) {
        return this._requireLlmModelService().delete(adapterId, modelId, metadata);
    }

    _requireLlmModelService() {
        if (!this._llmModelService) throw new Error('LLM model service not configured');
        return this._llmModelService;
    }

    // ─── Tenant / Account ─────────────────────────────────────────────────────
    //
    // Optional — only available when tenantService/accountService are built
    // (persistence.usecases.tenant/account configured, see GatewayFactory).
    // A Tenant owns one or more Accounts; an Account owns zero or more users
    // and holds one API key per LLM adapter, used by Orchestrator.llmCall to
    // resolve which key a given username's calls should use (falling back to
    // the Tenant's key for that adapter). There is deliberately no
    // "get decrypted API key" method here — only the internal resolution path
    // (TenantAwareApiKeyRepository) ever decrypts a stored key.

    /**
     * Creates a Tenant.
     * @param {string} name
     * @param {string} [description] - Informational text shown under the name.
     * @returns {Promise<object>} Created tenant document.
     */
    async tenantCreate(name, description = '', metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.create(name, description, metadata);
    }

    /**
     * Returns a Tenant by ID.
     * @param {string} id
     * @returns {Promise<object>} Tenant document.
     */
    async tenantGet(id, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.get(id, metadata);
    }

    /**
     * Lists all Tenants, each with accountCount / userCount (0 when the Account
     * service isn't configured) and llmCount (configured LLM keys, enabled or
     * disabled) for the management UI's cards.
     * @returns {Promise<object[]>}
     */
    async tenantList(metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const tenants = await this._tenantService.list(metadata);
        return Promise.all(tenants.map(async tenant => {
            const accounts = this._accountService ? await this._accountService.listByTenant(tenant.id, metadata) : [];
            return {
                ...tenant,
                accountCount: accounts.length,
                userCount: accounts.reduce((total, account) => total + (account.users?.length ?? 0), 0),
                llmCount: Object.keys(tenant.llms ?? {}).length,
            };
        }));
    }

    /**
     * Changes a Tenant's name and description.
     * @param {string} id
     * @param {{ name: string, description?: string }} fields
     * @returns {Promise<object>} Updated tenant document.
     */
    async tenantUpdate(id, fields, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.update(id, fields ?? {}, metadata);
    }

    /**
     * Removes a Tenant by ID.
     * @param {string} id
     * @returns {Promise<void>}
     */
    async tenantRemove(id, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.remove(id, metadata);
    }

    /**
     * Sets (encrypts and stores) a Tenant's API key for a given LLM adapter.
     * @param {string} tenantId
     * @param {string} adapterId - e.g. 'Claude', 'OpenAI', 'Gemini'.
     * @param {string} apiKey    - Plaintext API key — encrypted before persisting.
     * @param {string|null} [plan] - Informational plan/tier label (e.g. 'free',
     *   'paid') — different Tenants can hold a different plan for the same
     *   adapter since each has its own key. Purely descriptive.
     * @returns {Promise<void>}
     */
    /**
     * Adds one more API key to an LLM already configured for the Tenant (load
     * balancing across keys). @returns {Promise<{ keyId: string }>}
     */
    async tenantAddLlmKey(tenantId, adapterId, apiKey, opts = {}, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.addLlmKey(tenantId, adapterId, apiKey, opts, metadata);
    }

    async tenantSetLlmKeyEnabled(tenantId, adapterId, keyId, enabled, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setLlmKeyEnabled(tenantId, adapterId, keyId, enabled, metadata);
    }

    async tenantRemoveLlmKey(tenantId, adapterId, keyId, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.removeLlmKey(tenantId, adapterId, keyId, metadata);
    }

    async tenantSetLlm(tenantId, adapterId, apiKey, plan = null, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setLlm(tenantId, adapterId, apiKey, plan, metadata);
    }

    /**
     * Removes a Tenant's API key for a given LLM adapter.
     * @param {string} tenantId
     * @param {string} adapterId
     * @returns {Promise<void>}
     */
    /**
     * Enables or disables a Tenant's LLM adapter without touching its API key.
     * @param {boolean} enabled
     */
    async tenantSetLlmEnabled(tenantId, adapterId, enabled, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setLlmEnabled(tenantId, adapterId, enabled === true, metadata);
    }

    /**
     * How much the Tenant may use of an LLM: `{ rpm, tpm, models: { model: { rpm, tpm } } }` per minute
     * (the LLM's total and per model), enforced by TenantLlmLimiter on every call of the Tenant's users.
     * Same administrators as the Tenant's keys. 400 INVALID_LLM_LIMITS, 404 LLM_NOT_CONFIGURED.
     */
    async tenantSetLlmLimits(tenantId, adapterId, limits, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const result = await this._tenantService.setLlmLimits(tenantId, adapterId, limits ?? null, metadata);
        this.tenantLlmLimiter?.invalidate(tenantId);
        return result;
    }

    /** Removes a Tenant's limits for an LLM (its calls are no longer limited per Tenant). */
    async tenantClearLlmLimits(tenantId, adapterId, metadata = {}) {
        return this.tenantSetLlmLimits(tenantId, adapterId, null, metadata);
    }

    async tenantRemoveLlm(tenantId, adapterId, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.removeLlm(tenantId, adapterId, metadata);
    }

    /**
     * Lists the LLM adapters configured for this Tenant, enabled or disabled
     * (see TenantSeeder — a bad/unusable LLM stays listed with a reason
     * instead of disappearing). Never exposes ciphertext — only status and
     * the informational plan label.
     * @param {string} tenantId
     * @returns {Promise<Array<{adapterId: string, status: 'enabled'|'disabled', errorMessage: string|null, plan: string|null}>>}
     */
    async tenantListLlms(tenantId, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.listLlms(tenantId, metadata);
    }

    /**
     * Sets this Tenant's domain allow-list — used to filter MCP tool/
     * resource/prompt, Agent/Skill, and LLM listings down to what this
     * Tenant is allowed to see (see TenantDomainResolver). Pass an empty
     * array to clear it (unfiltered again).
     * @param {string} tenantId
     * @param {string[]} domains
     * @returns {Promise<void>}
     */
    // ─── Prompts ──────────────────────────────────────────────────────

    /** @private The `memory` extension needs persistence.usecases.conversationMemory. */
    _checkMemory(request) {
        if (request?.memory !== undefined && request.memory !== null && !this.conversationMemory) {
            throw Object.assign(new Error('conversation memory is not configured (persistence.usecases.conversationMemory)'), { httpStatus: 404, code: 'MEMORY_NOT_CONFIGURED' });
        }
    }

    /** @private A request's `prompt` reference → rendered messages and defaults (PromptService.apply). */
    async _applyPrompt(request) {
        if (!request?.prompt) return request;
        return this._requirePrompts().apply(request);
    }

    /** @private */
    _requirePrompts() {
        if (!this.prompts) throw Object.assign(new Error('prompt management is not configured (persistence.usecases.prompts)'), { httpStatus: 404, code: 'PROMPTS_NOT_CONFIGURED' });
        return this.prompts;
    }

    async promptsList(metadata = {}) { return this._requirePrompts().list(); }
    async promptsGet(name, metadata = {}) { return this._requirePrompts().get(name); }
    async promptsGetVersion(name, version, metadata = {}) { return this._requirePrompts().getVersion(name, version); }
    /** New immutable version (security.promptAdminRoles). */
    async promptsCreateVersion(name, body = {}, metadata = {}) { return this._requirePrompts().createVersion(name, body, metadata); }
    /** Points a label (production, staging…) at a version. */
    async promptsSetLabel(name, label, version, metadata = {}) { return this._requirePrompts().setLabel(name, label, version, metadata); }
    async promptsRemoveLabel(name, label, metadata = {}) { return this._requirePrompts().removeLabel(name, label, metadata); }
    /** Renders a prompt without calling any LLM (preview). */
    async promptsRender(ref = {}, metadata = {}) { return this._requirePrompts().render(ref); }

    // ─── Feedback ─────────────────────────────────────────────────────

    /** @private */
    _requireFeedback() {
        if (!this.feedback) throw Object.assign(new Error('feedback is not configured (persistence.usecases.feedback)'), { httpStatus: 404, code: 'FEEDBACK_NOT_CONFIGURED' });
        return this.feedback;
    }

    /** Feedback on one of the caller's LLM calls: { usageId | correlationId, score: -1..1, comment?, tags? }. */
    async feedbackSubmit(body = {}, metadata = {}) { return this._requireFeedback().submit(body, metadata); }
    async feedbackList(filter = {}, metadata = {}) { return this._requireFeedback().list(filter, metadata); }
    /** Average score and counts by model, prompt version, experiment variant… */
    async feedbackSummary(filter = {}, metadata = {}) { return this._requireFeedback().summary(filter, metadata); }

    // ─── Batch API (OpenAI-compatible) ─────────────────────────────────

    async batchFileUpload(file = {}, metadata = {}) { return this._requireBatch().uploadFile(file, metadata); }
    async batchFileGet(fileId, metadata = {}) { return this._requireBatch().getFile(fileId, metadata); }
    async batchFileList(filter = {}, metadata = {}) { return this._requireBatch().listFiles(filter, metadata); }
    async batchFileDelete(fileId, metadata = {}) { return this._requireBatch().deleteFile(fileId, metadata); }
    /** JSONL content of an input, output or error file. */
    async batchFileContent(fileId, metadata = {}) { return this._requireBatch().fileContent(fileId, metadata); }
    /** { input_file_id, endpoint: /v1/chat/completions | /v1/embeddings, completion_window: 24h, metadata? } */
    async batchCreate(body = {}, metadata = {}) { return this._requireBatch().createBatch(body, metadata); }
    async batchGet(batchId, metadata = {}) { return this._requireBatch().getBatch(batchId, metadata); }
    async batchList(filter = {}, metadata = {}) { return this._requireBatch().listBatches(filter, metadata); }
    async batchCancel(batchId, metadata = {}) { return this._requireBatch().cancelBatch(batchId, metadata); }

    /** @private */
    _requireBatch() {
        if (!this.batch) throw Object.assign(new Error('the Batch API is not enabled (persistence.usecases.batch)'), { httpStatus: 404, code: 'BATCH_NOT_CONFIGURED' });
        return this.batch;
    }

    // ─── MCP registry ─────────────────────────────────────────────────

    /**
     * With security.mcpApproverRoles, a connection added or changed by anyone else is `pending`
     * (its tools are neither listed nor callable) until an approver approves it — so nobody can
     * self-approve, nor swap the URL of an approved connection. Approvers may set the status.
     * @private
     */
    _withApprovalStatus(connection, metadata) {
        const approvers = this._mcpApproverRoles;
        if (!approvers) return connection;
        const isApprover = (metadata?.origin?.roles ?? []).some(r => approvers.includes(r));
        if (isApprover) return { ...connection, status: connection.status ?? 'approved' };
        return { ...connection, status: 'pending' };
    }

    /** @private */
    _requireMcpApprover(metadata) {
        const approvers = this._mcpApproverRoles;
        if (!approvers) throw Object.assign(new Error('MCP connection approval is not enabled (security.mcpApproverRoles)'), { httpStatus: 404, code: 'MCP_APPROVAL_NOT_CONFIGURED' });
        if (!(metadata?.origin?.roles ?? []).some(r => approvers.includes(r))) throw new ForbiddenError('only security.mcpApproverRoles can approve MCP connections', 'MCP_APPROVAL_FORBIDDEN');
    }

    async _setMcpStatus(name, status, metadata) {
        this._requireMcpApprover(metadata);
        const connection = await this._mcpGateway.getConnection(name);
        if (!connection) throw Object.assign(new Error(`MCP connection "${name}" not found`), { httpStatus: 404, code: 'MCP_CONNECTION_NOT_FOUND' });
        await this._mcpGateway.updateConnection({ ...connection, status, reviewedBy: metadata?.origin?.username ?? null, reviewedAt: new Date().toISOString() }, metadata);
        this._contentGuard?.invalidate();
        return { name, status };
    }

    /** Approves a pending connection: its tools become listed and callable (security.mcpApproverRoles). */
    async mcpApproveConnection(name, metadata = {}) { return this._setMcpStatus(name, 'approved', metadata); }

    /** Rejects a connection: its tools stay unavailable. */
    async mcpRejectConnection(name, metadata = {}) { return this._setMcpStatus(name, 'rejected', metadata); }

    /** A tool's registry view: status, flags and its schema history (last 5 versions). */
    async mcpToolHistory(toolName, metadata = {}) {
        const tool = await this._mcpGateway.getTool(toolName, metadata);
        if (!tool) throw Object.assign(new Error(`tool "${toolName}" not found`), { httpStatus: 404, code: 'TOOL_NOT_FOUND' });
        const a = tool.annotations ?? {};
        return { name: tool.name, connection: a.connection, enabled: a.enabled !== false, blocked: a.blocked ?? null, flagged: a.flagged ?? null,
            schemaHash: a.schemaHash ?? null, schemaChangedAt: a.schemaChangedAt ?? null, history: a.schemaHistory ?? [] };
    }

    // ─── Audit and privacy ────────────────────────────────────────────

    /** Administrative events, newest first (security.auditReaderRoles). 404 when not configured. */
    async auditList(filter = {}, metadata = {}) {
        if (!this.audit) throw Object.assign(new Error('the audit trail is not configured (persistence.usecases.audit)'), { httpStatus: 404, code: 'AUDIT_NOT_CONFIGURED' });
        return this.audit.query(filter, metadata);
    }

    /** One administrative event with its before/after snapshots (GET /audit/events/{id}). */
    async auditGet(id, metadata = {}) {
        if (!this.audit) throw Object.assign(new Error('the audit trail is not configured (persistence.usecases.audit)'), { httpStatus: 404, code: 'AUDIT_NOT_CONFIGURED' });
        return this.audit.get(id, metadata);
    }

    /** Right to erasure for one user (security.privacyAdminRoles). Counts only. */
    async privacyEraseUser(username, metadata = {}) {
        return this.privacy.eraseUser(username, metadata);
    }

    /** Erasures done (security.privacyAdminRoles), from the audit trail; `username` = was that user erased (by alias). */
    async privacyErasures(filter = {}, metadata = {}) {
        if (!this.audit) throw Object.assign(new Error('the audit trail is not configured (persistence.usecases.audit)'), { httpStatus: 404, code: 'AUDIT_NOT_CONFIGURED' });
        return this.privacy.erasures(this.audit, filter, metadata);
    }

    /** Features enabled in this deployment (GET /admin/capabilities), for the console to show only those. */
    async adminCapabilities(metadata = {}) {
        return typeof this.capabilities === 'function' ? this.capabilities() : {};
    }

    /**
     * Live resilience state of the replica that answers (GET /admin/resilience): circuit breakers,
     * per-replica rate limiters, provider limits (cluster-wide buckets, as this replica sees them)
     * and API keys cooling down. security.resilienceReaderRoles restricts it (403).
     */
    async adminResilience(metadata = {}) {
        if (!this.resilience) return { circuits: [], localRateLimits: [], providerLimits: [], keyCooldowns: [] };
        const allowed = this.resilience.readerRoles;
        if (allowed?.length && !(metadata?.origin?.roles ?? []).some(r => allowed.includes(r))) {
            throw new ForbiddenError('only security.resilienceReaderRoles can read the resilience state', 'RESILIENCE_FORBIDDEN');
        }
        return this.resilience.status();
    }

    // ─── Runtime config ───────────────────────────────────────────────
    // routing.models, rateLimits, cache, guardrails — editable without a redeploy.

    async runtimeConfigList(metadata = {}) { return this._requireRuntimeConfig().list(); }
    async runtimeConfigGet(section, metadata = {}) { return this._requireRuntimeConfig().get(section); }
    /** opts.expectedVersion (HTTP If-Match): 409 RUNTIME_CONFIG_CONFLICT when the section changed since it was read. */
    async runtimeConfigSet(section, value, metadata = {}, opts = {}) { return this._requireRuntimeConfig().set(section, value, metadata, opts); }
    async runtimeConfigDelete(section, metadata = {}, opts = {}) { return this._requireRuntimeConfig().delete(section, metadata, opts); }
    /** Previous versions of a section, newest first (the last 20). */
    async runtimeConfigHistory(section, metadata = {}) { return this._requireRuntimeConfig().history(section); }
    /** Puts back the value a section had at `version`, as a new version. */
    async runtimeConfigRollback(section, version, metadata = {}, opts = {}) { return this._requireRuntimeConfig().rollback(section, version, metadata, opts); }

    /** @private */
    _requireRuntimeConfig() {
        if (!this.runtimeConfig) throw Object.assign(new Error('runtime config is not enabled (persistence.usecases.runtimeConfig)'), { httpStatus: 404, code: 'RUNTIME_CONFIG_NOT_CONFIGURED' });
        return this.runtimeConfig;
    }

    // ─── Data residency ───────────────────────────────────────────────

    /**
     * Regions a Tenant's prompts may be sent to: only models served there (card `regions`)
     * and provider keys declared there (`region`) are used; none → 409 RESIDENCY_UNSATISFIABLE.
     * security.residencyAdminRoles → 403.
     */
    async tenantSetResidency(tenantId, { regions } = {}, metadata = {}) {
        this._requireResidencyAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const tenant = await this._tenantService.setResidency(tenantId, regions?.length ? { regions } : null, metadata);
        this.residencyStage?.invalidate();
        return tenant;
    }

    async tenantClearResidency(tenantId, metadata = {}) {
        this._requireResidencyAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const tenant = await this._tenantService.setResidency(tenantId, null, metadata);
        this.residencyStage?.invalidate();
        return tenant;
    }

    /** Region of one of a Tenant's provider keys (null clears it). security.residencyAdminRoles → 403. */
    /**
     * Endpoint of one of a Tenant's provider keys (a proxy, a private or regional endpoint): every
     * call with that key goes there. null = the adapter's default. Same administrators as the keys.
     */
    async tenantSetLlmKeyBaseUrl(tenantId, adapterId, keyId, baseUrl, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setLlmKeyBaseUrl(tenantId, adapterId, keyId, baseUrl ?? null, metadata);
    }

    async tenantSetLlmKeyRegion(tenantId, adapterId, keyId, region, metadata = {}) {
        this._requireResidencyAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setLlmKeyRegion(tenantId, adapterId, keyId, region ?? null, metadata);
    }

    /** @private */
    _requireResidencyAdmin(metadata) {
        const admins = this._residencyAdminRoles;
        if (!admins) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => admins.includes(r))) throw new ForbiddenError('only security.residencyAdminRoles can change data residency', 'RESIDENCY_FORBIDDEN');
    }

    // ─── Network (IP allow-lists) ──────────────────────────────────────

    /** Restricts a Tenant's users to these CIDRs (IPv4/IPv6; 400 INVALID_CIDR). security.networkAdminRoles → 403. */
    async tenantSetNetwork(tenantId, { allowedCidrs } = {}, metadata = {}) {
        this._requireNetworkAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const cidrs = NetworkGuard.validate(allowedCidrs);
        const tenant = await this._tenantService.setNetwork(tenantId, cidrs.length ? { allowedCidrs: cidrs } : null, metadata);
        this.networkGuard?.invalidate();
        return tenant;
    }

    async tenantClearNetwork(tenantId, metadata = {}) {
        this._requireNetworkAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const tenant = await this._tenantService.setNetwork(tenantId, null, metadata);
        this.networkGuard?.invalidate();
        return tenant;
    }

    /** @private */
    _requireNetworkAdmin(metadata) {
        const admins = this._networkAdminRoles;
        if (!admins) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => admins.includes(r))) throw new ForbiddenError('only security.networkAdminRoles can change network policies', 'NETWORK_FORBIDDEN');
    }

    // ─── Guardrails (guardrails.policies) ─────────────────────────────

    /** The configured policies and the default one. 404 GUARDRAILS_NOT_CONFIGURED when there are none. */
    async guardrailsDescribe(metadata = {}) {
        return this._requireGuardrails().describe();
    }

    /** Assigns a guardrails policy to a Tenant (security.guardrailsAdminRoles → 403; unknown policy → 400). */
    async tenantSetGuardrails(tenantId, policy, metadata = {}) {
        const guard = this._requireGuardrails();
        this._requireGuardrailsAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        if (!guard.hasPolicy(policy)) {
            throw Object.assign(new Error(`unknown guardrails policy "${policy}" (configured: ${guard.policyNames.join(', ')})`), { httpStatus: 400, code: 'INVALID_GUARDRAIL_POLICY' });
        }
        const tenant = await this._tenantService.setGuardrails(tenantId, policy, metadata);
        guard.invalidate();
        return tenant;
    }

    /** Back to the default policy. */
    async tenantClearGuardrails(tenantId, metadata = {}) {
        const guard = this._requireGuardrails();
        this._requireGuardrailsAdmin(metadata);
        if (!this._tenantService) throw new Error('Tenant service not configured');
        const tenant = await this._tenantService.setGuardrails(tenantId, null, metadata);
        guard.invalidate();
        return tenant;
    }

    /** @private */
    _requireGuardrails() {
        if (!this._contentGuard) throw Object.assign(new Error('guardrails are not configured (guardrails.policies)'), { httpStatus: 404, code: 'GUARDRAILS_NOT_CONFIGURED' });
        return this._contentGuard;
    }

    /** @private */
    _requireGuardrailsAdmin(metadata) {
        const admins = this._guardrailsAdminRoles;
        if (!admins) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => admins.includes(r))) throw new ForbiddenError('only security.guardrailsAdminRoles can assign guardrails policies', 'GUARDRAILS_FORBIDDEN');
    }

    async tenantSetDomains(tenantId, domains, metadata = {}) {
        if (!this._tenantService) throw new Error('Tenant service not configured');
        return this._tenantService.setDomains(tenantId, domains, metadata);
    }

    /**
     * Creates an Account under a Tenant.
     * @param {string} tenantId
     * @param {string} name
     * @returns {Promise<object>} Created account document.
     */
    async accountCreate(tenantId, name, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.toPublic(await this._accountService.create(tenantId, name, metadata));
    }

    /**
     * Returns an Account by ID.
     * @param {string} id
     * @returns {Promise<object>} Account document.
     */
    async accountGet(id, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.toPublic(await this._accountService.get(id, metadata));
    }

    /**
     * Lists the Accounts belonging to a Tenant.
     * @param {string} tenantId
     * @returns {Promise<object[]>}
     */
    async accountListByTenant(tenantId, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return (await this._accountService.listByTenant(tenantId, metadata)).map(a => this._accountService.toPublic(a));
    }

    /**
     * Returns the Account a given username belongs to, or null.
     * @param {string} username
     * @returns {Promise<object|null>}
     */
    async accountGetByUsername(username, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.toPublic(await this._accountService.getByUsername(username, metadata));
    }

    /**
     * Removes an Account by ID.
     * @param {string} id
     * @returns {Promise<void>}
     */
    async accountRemove(id, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.remove(id, metadata);
    }

    /**
     * How much an Account may use of an LLM: `{ rpm, tpm, models: { model: { rpm, tpm } } }` per minute
     * (the LLM's total and per model), enforced by TenantLlmLimiter on its users' calls, on top of the
     * Tenant's own limit for that LLM. The LLM must be configured on the Account's Tenant.
     * 400 INVALID_LLM_LIMITS, 404 LLM_NOT_CONFIGURED.
     */
    async accountSetLlmLimits(accountId, adapterId, limits, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        const tenantLookup = this._tenantService ? (tenantId) => this._tenantService.get(tenantId) : null;
        const result = await this._accountService.setLlmLimits(accountId, adapterId, limits ?? null, { tenantLookup }, metadata);
        this.tenantLlmLimiter?.invalidateAccount(accountId);
        return result;
    }

    /** Removes an Account's limits for an LLM (only its Tenant's limit applies then). */
    async accountClearLlmLimits(accountId, adapterId, metadata = {}) {
        return this.accountSetLlmLimits(accountId, adapterId, null, metadata);
    }

    /**
     * Associates a username with an Account — consuming calls made by this
     * user will resolve their LLM API keys through this Account. `apikey`
     * is optional — JWT auth already identifies most users everywhere; only
     * set one if this user needs to authenticate on endpoints that don't
     * propagate a JWT identity (see AuthenticationAccountApiKeyAdapter).
     * Hashed (to authenticate) and encrypted (so its user can read it back,
     * see accountMyApiKey) before persisting.
     * @param {string} accountId
     * @param {string} username
     * @param {string} [apikey]  - Plaintext personal API key — hashed and encrypted before persisting.
     * @returns {Promise<object>} Updated account document.
     */
    async accountAddUser(accountId, username, apikey, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        this._requireAccessAdmin(metadata, { roles: null });
        return this._accountService.toPublic(await this._accountService.addUser(accountId, username, apikey, metadata));
    }

    /**
     * Removes a username's association with an Account.
     * @param {string} accountId
     * @param {string} username
     * @returns {Promise<object>} Updated account document.
     */
    async accountRemoveUser(accountId, username, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.toPublic(await this._accountService.removeUser(accountId, username, metadata));
    }

    /**
     * Lists the users associated with an Account.
     * @param {string} accountId
     * @returns {Promise<Array<{username: string, hasApiKey: boolean, apikeyFromConfig: boolean}>>}
     */
    async accountListUsers(accountId, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        return this._accountService.listUsers(accountId, metadata);
    }

    /**
     * Generates (or regenerates) a user's personal API key — the previous one
     * stops authenticating. The plaintext is returned once here; its user can
     * read it again through accountMyApiKey().
     * @param {string} accountId
     * @param {string} username
     * @returns {Promise<{username: string, apikey: string}>}
     */
    // ─── Managed API keys ─────────────────────────────────────────────
    // Several keys per user, with expiry, scopes { models, routes, tools }, roles (some of the user's) and rotation.
    // security.apiKeyAdminRoles (when set) may manage anyone's keys; a user always manages
    // their own (also through /me/apikeys).

    async accountCreateApiKey(accountId, username, opts = {}, metadata = {}) {
        this._requireKeyManager(username, metadata);
        return this._requireAccounts().createApiKey(accountId, username, await this._withKeyRoles(accountId, username, opts, metadata), metadata);
    }

    async accountListApiKeys(accountId, username, metadata = {}) {
        this._requireKeyManager(username, metadata);
        return this._requireAccounts().listApiKeys(accountId, username, metadata);
    }

    async accountRevokeApiKey(accountId, username, keyId, metadata = {}) {
        this._requireKeyManager(username, metadata);
        return this._requireAccounts().revokeApiKey(accountId, username, keyId, metadata);
    }

    async accountRotateApiKey(accountId, username, keyId, opts = {}, metadata = {}) {
        this._requireKeyManager(username, metadata);
        return this._requireAccounts().rotateApiKey(accountId, username, keyId, opts, metadata);
    }

    /** The caller's own keys, and the roles they can choose from: { accountId, username, roles, keys }. */
    async meListApiKeys(metadata = {}) {
        const { accountId, username } = await this._me(metadata);
        const users = await this._requireAccounts().listUsers(accountId, metadata);
        const roles = users.find(u => u.username === username)?.roles ?? [];
        return { accountId, username, roles, keys: await this._requireAccounts().listApiKeys(accountId, username, metadata) };
    }

    async meCreateApiKey(opts = {}, metadata = {}) {
        this._requireUnscoped(metadata);
        const { accountId, username } = await this._me(metadata);
        return this._requireAccounts().createApiKey(accountId, username, await this._withKeyRoles(accountId, username, opts, metadata), metadata);
    }

    async meRevokeApiKey(keyId, metadata = {}) {
        const { accountId, username } = await this._me(metadata);
        return this._requireAccounts().revokeApiKey(accountId, username, keyId, metadata);
    }

    async meRotateApiKey(keyId, opts = {}, metadata = {}) {
        this._requireUnscoped(metadata);
        const { accountId, username } = await this._me(metadata);
        return this._requireAccounts().rotateApiKey(accountId, username, keyId, opts, metadata);
    }

    /** @private */
    _requireAccounts() {
        if (!this._accountService) throw Object.assign(new Error('Account service not configured'), { httpStatus: 404, code: 'ACCOUNTS_NOT_CONFIGURED' });
        return this._accountService;
    }

    /** @private */
    async _me(metadata) {
        const username = metadata?.origin?.username;
        const account = username ? await this._requireAccounts().getByUsername(username) : null;
        if (!account) throw Object.assign(new Error('the caller has no account'), { httpStatus: 404, code: 'USER_NOT_FOUND' });
        return { accountId: account.id, username };
    }

    /**
     * The gateway roles of a user, with what each one is made of, and the ones they could still get.
     * @returns {Promise<{ roles: { name: string, permissions: string[], exists: boolean }[], available: string[] }>}
     */
    async accountListUserRoles(accountId, username, metadata = {}) {
        const names = await this._userRoles(accountId, username, metadata);
        const catalog = new Map((await this._authorizationService.listRoles(metadata)).records.map(r => [r.name, r]));
        return {
            roles: names.map(name => ({ name, permissions: catalog.get(name)?.permissions ?? [], exists: catalog.has(name) })),
            available: [...catalog.keys()].filter(name => !names.includes(name)).sort(),
        };
    }

    /**
     * What a user may use with a personal API key — any of their keys, or one of them — and which role and
     * permission give it. A signed-in user brings the roles of their login instead (see meListAccess).
     *
     * @param {object} query
     * @param {string} query.kind     - models, tools, resources, prompts, skills or connections.
     * @param {string} [query.apikey] - Id of one of the user's keys: its roles and scopes only.
     * @param {string} [query.q]      - Searches names, descriptions, roles and permissions.
     * @param {number} [query.limit=20]
     * @param {number} [query.offset=0]
     * @returns {Promise<{ kind: string, enforced: boolean, roles: string[], items: object[], total: number, limit: number, offset: number }>}
     *   `enforced` false: roles don't limit this kind (yet), so everything of it can be used.
     */
    async accountListAccess(accountId, username, query = {}, metadata = {}) {
        this._requireKeyManager(username, metadata);
        const userRoles = await this._userRoles(accountId, username, metadata);
        // Whoever asks, it is about API keys.
        const strict = this._mcpGateway.isStrict({ origin: { credentialId: query.apikey ?? 'any' } });
        if (!query.apikey) return this._accessOf({ username, roles: userRoles, strict }, query, metadata);
        const key = (await this._requireAccounts().listApiKeys(accountId, username, metadata)).find(k => k.id === query.apikey);
        if (!key) throw Object.assign(new Error(`API key "${query.apikey}" not found`), { httpStatus: 404, code: 'API_KEY_NOT_FOUND' });
        if (key.status !== 'active') throw Object.assign(new Error(`API key "${query.apikey}" is ${key.status}: it gives access to nothing`), { httpStatus: 409, code: 'API_KEY_NOT_ACTIVE' });
        const roles = key.roles ? key.roles.filter(r => userRoles.includes(r)) : userRoles;
        return this._accessOf({ username, roles, scopes: key.scopes, strict }, query, metadata);
    }

    /** The same for the caller, with the credential they are using — or, signed in, with one of their keys. */
    async meListAccess(query = {}, metadata = {}) {
        if (query.apikey) {
            const { accountId, username } = await this._me(metadata);
            return this.accountListAccess(accountId, username, query, metadata);
        }
        const { username, roles, scopes } = metadata?.origin ?? {};
        return this._accessOf({ username, roles: roles ?? [], scopes, strict: this._mcpGateway.isStrict(metadata) }, query, metadata);
    }

    /** @private */
    async _accessOf({ username, roles, scopes = null, strict }, query, metadata) {
        const page = accessQuery(query);
        const authorization = this._authorizationService;
        const domains = await this._resolveDomains({ origin: { username } });
        const [listed, grants, enforced] = await Promise.all([
            this._recentCatalog(page.kind, domains, metadata),
            authorization.explainGrants(roles),
            strict || (page.kind === 'models' ? authorization.hasModelPermissions() : ['tools', 'skills'].includes(page.kind)),
        ]);
        let catalog = listed;
        if (page.kind === 'tools') {
            // Tools are listed by name: their connection is only needed if some connection is granted.
            const connections = await this._mcpGateway.toolConnections(grants.flatMap(g => g.grants.connections ?? []), { domains });
            catalog = listed.map(item => ({ ...item, connection: connections.get(item.name) ?? null }));
        }
        const matches = (name, patterns) => authorization.matchesGrant(name, patterns);
        const describe = page.kind === 'tools' ? items => this._describeTools(items, metadata) : undefined;
        return { kind: page.kind, enforced, roles, ...await accessPage({ catalog, grants, matches, enforced, scopes, describe, query: page }), limit: page.limit, offset: page.offset };
    }

    /** @private Tools have long descriptions and there are hundreds: they are read only for the ones to show or search. */
    async _describeTools(items, metadata) {
        const tools = new Map((await this._mcpGateway.getTools(items.map(i => i.name), metadata, { view: 'simple' })).map(t => [t.name, t]));
        return items.map(i => ({ ...i, description: tools.get(i.name)?.description || null }));
    }

    /** @private _catalog() kept 30 s: searching and paging would read hundreds of tools on every step. */
    async _recentCatalog(kind, domains, metadata) {
        this._catalogs ??= new Map();
        const now = Date.now();
        for (const [key, entry] of this._catalogs) if (entry.expires <= now) this._catalogs.delete(key);
        const key = JSON.stringify([kind, domains]);
        if (!this._catalogs.has(key)) {
            const items = this._catalog(kind, domains, metadata);
            items.catch(() => this._catalogs.delete(key));
            this._catalogs.set(key, { items, expires: now + 30000 });
        }
        return this._catalogs.get(key).items;
    }

    /** Adds roles to the ones the user has. Same checks as accountSetUserRoles(). */
    async accountAddUserRoles(accountId, username, roles, metadata = {}) {
        this._requireAccessAdmin(metadata);
        if (!Array.isArray(roles) || !roles.length) throw Object.assign(new Error('roles must be a list with at least one role name'), { httpStatus: 400, code: 'INVALID_ROLES' });
        await this._requireKnownRoles(roles);
        const current = await this._userRoles(accountId, username, metadata);
        return this._requireAccounts().setUserRoles(accountId, username, [...current, ...roles], metadata);
    }

    /** Takes one role from the user; their API keys lose it at once. 404 when the user doesn't have it. */
    async accountRemoveUserRole(accountId, username, roleName, metadata = {}) {
        this._requireAccessAdmin(metadata);
        const current = await this._userRoles(accountId, username, metadata);
        if (!current.includes(roleName)) throw Object.assign(new Error(`user "${username}" does not have the role "${roleName}"`), { httpStatus: 404, code: 'ROLE_NOT_ASSIGNED' });
        return this._requireAccounts().setUserRoles(accountId, username, current.filter(r => r !== roleName), metadata);
    }

    /** @private */
    async _userRoles(accountId, username, metadata) {
        const user = (await this._requireAccounts().listUsers(accountId, metadata)).find(u => u.username === username);
        if (!user) throw Object.assign(new Error(`user "${username}" not found in account "${accountId}"`), { httpStatus: 404, code: 'USER_NOT_FOUND' });
        return user.roles ?? [];
    }

    /** @private */
    async _requireKnownRoles(roles) {
        for (const role of Array.isArray(roles) ? roles : []) {
            if (typeof role === 'string' && role.trim() && !(await this._authorizationService.getRole(role.trim()))) {
                throw Object.assign(new Error(`role "${role}" does not exist`), { httpStatus: 400, code: 'UNKNOWN_ROLE' });
            }
        }
    }

    /** @private A new key says which of its user's roles it has; only a user without roles gets a key without them. */
    async _withKeyRoles(accountId, username, opts, metadata) {
        if (opts?.roles && (!Array.isArray(opts.roles) || opts.roles.length)) return opts;
        const available = await this._userRoles(accountId, username, metadata);
        if (available.length) throw Object.assign(new Error(`choose at least one role for the API key: ${available.join(', ')}`), { httpStatus: 400, code: 'ROLES_REQUIRED' });
        return { ...opts, roles: null };
    }

    /**
     * The gateway roles of a user when they authenticate with a personal API key (a JWT brings its
     * own): what decides which tools the key may call. Replaces the whole list; [] removes them.
     * security.userRoleAdminRoles, when set → 403; never with an API key. 400 INVALID_ROLES /
     * UNKNOWN_ROLE, 404 for an unknown user.
     */
    async accountSetUserRoles(accountId, username, roles, metadata = {}) {
        this._requireAccessAdmin(metadata);
        await this._requireKnownRoles(roles);
        return this._requireAccounts().setUserRoles(accountId, username, roles, metadata);
    }

    /**
     * @private Who may change what others — or they themselves — are allowed to do. An API key never
     * can: it would be able to widen its own permissions, or to take over a user who has more.
     */
    _requireAccessAdmin(metadata, { roles = this._userRoleAdminRoles } = {}) {
        if (metadata?.origin?.credentialId) throw new ForbiddenError('users, roles and permissions can\'t be managed with an API key: sign in', 'API_KEY_NOT_ALLOWED');
        if (roles && !(metadata?.origin?.roles ?? []).some(r => roles.includes(r))) {
            throw new ForbiddenError('only security.userRoleAdminRoles can manage roles and permissions', 'USER_ROLES_FORBIDDEN');
        }
    }

    /** @private A key with scopes or only some of its owner's roles must not get their full access through another key. */
    _requireUnscoped(metadata) {
        if (metadata?.origin?.scopes || metadata?.origin?.rolesLimited) throw new ForbiddenError('an API key with scopes or its own roles can\'t manage or read API keys', 'API_KEY_NOT_ALLOWED');
    }

    /** @private A user manages their own keys; others' only with security.apiKeyAdminRoles (when set). */
    _requireKeyManager(username, metadata) {
        this._requireUnscoped(metadata);
        const admins = this._apiKeyAdminRoles;
        if (metadata?.origin?.username === username) return;
        this._requireAccessAdmin(metadata, { roles: null });
        if (!admins) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => admins.includes(r))) throw new ForbiddenError('only security.apiKeyAdminRoles can manage other users\' API keys', 'API_KEY_FORBIDDEN');
    }

    async accountGenerateApiKey(accountId, username, metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        this._requireAccessAdmin(metadata, { roles: null });
        return this._accountService.generateApiKey(accountId, username, metadata);
    }

    /**
     * The personal API key of the caller (metadata.origin.username), to call
     * the gateway as an external system would (X-Api-Key). `apikey` is null
     * when the caller has none, or one that can't be read back (regenerate it).
     * @returns {Promise<{username: string|null, accountId: string|null, apikey: string|null}>}
     */
    async accountMyApiKey(metadata = {}) {
        if (!this._accountService) throw new Error('Account service not configured');
        this._requireUnscoped(metadata);
        return this._accountService.getUserApiKey(metadata.origin?.username ?? null, metadata);
    }

    // ─── Sessions ─────────────────────────────────────────────────────────────

    /**
     * Lists all active GatewayClient sessions (cross-pod via Redis).
     * @param {object} [filters={}]
     * @returns {Promise<Array<{sessionId, name, username, sourceIp, targetIp, connectedAt}>>}
     */
    async listSessions(filters = {}, metadata = {}) {
        if (!this._sessionService) return [];
        return this._sessionService.listSessions(filters, metadata);
    }

    /**
     * Returns metadata for a single session by sessionId.
     * @param {string} sessionId
     * @returns {Promise<object>}
     */
    async getSession(sessionId, metadata = {}) {
        if (!this._sessionService) throw new Error(`Session not found: ${sessionId}`);
        return this._sessionService.getSession(sessionId, metadata);
    }

    /**
     * Closes the WebSocket (if open) and removes the session from memory and Redis.
     * @param {string} sessionId
     * @returns {Promise<{ ok: boolean }>}
     */
    async deleteSession(sessionId, metadata = {}) {
        if (!this._sessionService) return { ok: true };
        return this._sessionService.deleteSession(sessionId, metadata);
    }

    /**
     * Removes orphan sessions — entries in Redis with no live WebSocket in memory.
     * Call on gateway startup to clean up sessions from a previous process.
     * @returns {Promise<{ removed: string[], count: number }>}
     */
    async cleanOrphanSessions(metadata = {}) {
        if (!this._sessionService) return { removed: [], count: 0 };
        return this._sessionService.cleanOrphanSessions(metadata);
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────────

    /**
     * Flushes telemetry (pending spans/metrics batched by the OTel SDK are lost
     * otherwise on process exit) before the process terminates.
     * Call from a SIGTERM/SIGINT handler, or explicitly before process.exit().
     * @returns {Promise<void>}
     */
    // ─── Model prices (FinOps) ────────────────────────────────────────────────

    /** Current price of every priced model: [{ adapterId, model, price, source: 'card'|'runtime', version }]. */
    async llmListPrices(metadata = {}) {
        return this._requirePrices().list();
    }

    /** Price history and current price of one model. */
    async llmGetPrice(adapterId, model, metadata = {}) {
        return this._requirePrices().history(adapterId, model);
    }

    /**
     * Adds a price for a model (append-only; effectiveFrom defaults to now).
     * security.finopsAdminRoles → 403; persistence.usecases.llmPrice missing → 404.
     * @param {object} price - { input, output, cacheWrite?, cacheRead?, effectiveFrom? } USD per 1M tokens.
     */
    async llmSetPrice(adapterId, model, price = {}, metadata = {}) {
        return this._requirePrices().setPrice(adapterId, model, price, metadata);
    }

    /** Withdraws a runtime price not in effect yet (DELETE …/prices/{model}?effectiveFrom=); 409 PRICE_IN_EFFECT otherwise. */
    async llmRetirePrice(adapterId, model, effectiveFrom, metadata = {}) {
        return this._requirePrices().retirePrice(adapterId, model, effectiveFrom, metadata);
    }

    /** @private */
    _requirePrices() {
        if (!this._priceCatalog) throw Object.assign(new Error('price catalog not configured'), { httpStatus: 404, code: 'PRICES_NOT_CONFIGURED' });
        return this._priceCatalog;
    }

    // ─── FinOps limits (budgets / quotas) ─────────────────────────────────────

    async finopsListLimits(metadata = {}) {
        return this._requireLimits().list();
    }

    async finopsGetLimit(id, metadata = {}) {
        return this._requireLimits().get(id);
    }

    /** Creates or replaces a limit (security.finopsAdminRoles → 403). See Limit.js for the shape. */
    async finopsSaveLimit(id, limit = {}, metadata = {}) {
        return this._requireLimits().save(id, limit, metadata);
    }

    async finopsDeleteLimit(id, metadata = {}) {
        return this._requireLimits().delete(id, metadata);
    }

    /** Consumption in the current window: { current, remaining, utilization, windowEndsAt, … }. */
    async finopsLimitStatus(id, scopeId, metadata = {}) {
        return this._requireLimits().status(id, scopeId);
    }

    /** @private */
    _requireLimits() {
        if (!this._limitService) throw Object.assign(new Error('limits are not configured (finops.limits / persistence.usecases.finopsLimit)'), { httpStatus: 404, code: 'LIMITS_NOT_CONFIGURED' });
        return this._limitService;
    }

    // ─── Usage records (persistence.usecases.usage) ───────────────────────────

    /**
     * Usage records, newest first. Callers with a `security.usageAdminRoles`
     * role see every record; anyone else only their own.
     * @param {object} [filter] - { from, to, username, accountId, tenantId, credentialId, adapterId, model,
     *   status, route, taskId, correlationId, agentName, limit, cursor }
     * @returns {Promise<{ records: object[], nextCursor: string|null }>}
     */
    async usageList(filter = {}, metadata = {}) {
        return this._requireUsage().list(filter, metadata);
    }

    /**
     * Usage and cost aggregated by `groupBy` (tenantId, accountId, username, credentialId,
     * agentName, adapterId, model, route, status, day, month). Same visibility as usageList().
     * @returns {Promise<{ groupBy: string[], rows: object[], truncated: boolean }>}
     */
    async usageSummary(filter = {}, metadata = {}) {
        return this._requireUsage().summary(filter, metadata);
    }

    /** The caller's own usage summary (GET /me/usage). */
    async usageMySummary(filter = {}, metadata = {}) {
        return this._requireUsage().mySummary(filter, metadata);
    }

    /** Sessions with usage and cost, most recent first (GET /usage/sessions?q=&from=&to=&limit=&offset=). */
    async usageSessions(filter = {}, metadata = {}) {
        return this._requireUsage().sessions(filter, metadata);
    }

    /**
     * Cost of one session with its breakdown and status (GET /usage/sessions/{sessionId}). With
     * `{ provider: true }` it also asks the provider for what it charged for its own sessions
     * (ElevenLabs conversations, `providerSessionId` of the records): `providerReported[]` with
     * { adapterId, providerSessionId, status: REPORTED|PENDING|ERROR, costUsd, breakdown, detail } —
     * read on demand, the usage records keep the gateway's estimate.
     */
    async usageSessionCost(sessionId, metadata = {}, { provider = false } = {}) {
        const usage = this._requireUsage();
        const cost = await usage.sessionCost(sessionId, metadata);
        if (!provider || cost.status === 'NO_USAGE') return cost;
        const seen = new Map();
        let cursor = null;
        do {
            const page = await usage.list({ sessionId, limit: 1000, ...(cursor ? { cursor } : {}) }, metadata);
            for (const r of page.records) {
                if (r.providerSessionId && !seen.has(`${r.adapterId}|${r.providerSessionId}`)) seen.set(`${r.adapterId}|${r.providerSessionId}`, r);
            }
            cursor = page.nextCursor;
        } while (cursor);
        const pipeline = this._orchestrator.llmCallPipeline;
        cost.providerReported = await Promise.all([...seen.values()].map(async (r) => {
            try {
                return { adapterId: r.adapterId, providerSessionId: r.providerSessionId, ...await pipeline.providerSessionCost({ adapterId: r.adapterId, username: r.username, providerSessionId: r.providerSessionId }) };
            } catch (err) {
                return { adapterId: r.adapterId, providerSessionId: r.providerSessionId, status: 'ERROR', costUsd: null, breakdown: null, detail: err.message };
            }
        }));
        return cost;
    }

    // ─── Conversation memory (memory extension of the chat routes) ─────────────

    /** @private */
    _requireMemory() {
        if (!this.conversationMemory) throw Object.assign(new Error('conversation memory is not configured (persistence.usecases.conversationMemory)'), { httpStatus: 404, code: 'MEMORY_NOT_CONFIGURED' });
        return this.conversationMemory;
    }

    /** The caller's own conversations (GET /me/conversations): { sessionId, parentSessionId, messages, firstAt, lastAt }, newest first. Cost per conversation: GET /me/usage?groupBy=sessionId. */
    async memoryMySessions(filter = {}, metadata = {}) {
        const username = metadata?.origin?.username;
        if (!username) throw Object.assign(new Error('an authenticated user is required'), { httpStatus: 401, code: 'UNAUTHENTICATED' });
        return this._requireMemory().sessions(username, { limit: Math.min(Number(filter.limit) || 100, 1000) });
    }

    /** Deletes one of the caller's conversations (DELETE /me/conversations/{sessionId}) and its Secure Data vault. */
    async memoryDeleteMySession(sessionId, metadata = {}) {
        const username = metadata?.origin?.username;
        if (!username) throw Object.assign(new Error('an authenticated user is required'), { httpStatus: 401, code: 'UNAUTHENTICATED' });
        return this._requireMemory().deleteSession(username, sessionId, this._secureDataVaultRepository ?? null);
    }

    /** usageSummary() as a downloadable CSV/JSON: { contentType, body }. */
    async usageExport(filter = {}, metadata = {}) {
        return this._requireUsage().export(filter, metadata);
    }

    /** One usage record (404 when missing or not visible to the caller). */
    async usageGet(id, metadata = {}) {
        return this._requireUsage().get(id, metadata);
    }

    /** @private */
    _requireUsage() {
        if (!this._usageService) {
            throw Object.assign(new Error('usage records are not configured (persistence.usecases.usage)'), { httpStatus: 404, code: 'USAGE_NOT_CONFIGURED' });
        }
        return this._usageService;
    }

    async close() {
        // Realtime voice first: open calls may end (drainTimeoutMs) instead of being cut by a deploy.
        for (const adapter of (this._transportAdapters ?? []).filter(a => a?.constructor?.name === 'AiGatewayRealtimeAdapter')) {
            try { await adapter.stop(); } catch { /* best effort */ }
        }
        // Then the rest of the transports: no new requests, and those in flight may end (each one has its own limit).
        await Promise.all((this._transportAdapters ?? []).filter(a => a?.constructor?.name !== 'AiGatewayRealtimeAdapter')
            .map(a => within(Promise.resolve().then(() => a.stop?.()), 12000).catch(() => { })));
        // Every step runs even if an earlier one fails (e.g. the audit store's connection is already
        // gone at SIGTERM): one failing store must not lose the usage records buffered in another.
        const steps = [
            ['batch', () => this.batch?.stop()],
            ['providerCostReconciler', () => this.providerCostReconciler?.stop()],
            ['audit', () => this.audit?.close()],
            ['usage', () => this._usageService?.close()],
            ['runtimeConfig', () => this.runtimeConfig?.close()],
            ['telemetry', () => this.telemetry?.flush()],
        ];
        const failures = [];
        for (const [name, step] of steps) {
            // Limited: a store that doesn't answer must not take the time of the steps after it.
            try { await within(Promise.resolve().then(step), 8000); } catch (err) {
                failures.push(err);
                closeLog.error(`close: ${name} failed: ${err.message}`);
            }
        }
        if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, `close: ${failures.length} steps failed`);
    }
};