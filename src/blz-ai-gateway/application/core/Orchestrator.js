// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const { AccessPolicy, PREAUTHORIZED } = require('./security/AccessPolicy.js');
const log = require('../helper/Log.js').get('Orchestrator');

const EventEmitter = require('events');
const CallerCredentials = require('../helper/CallerCredentials.js');
const UpstreamError = require('../helper/UpstreamError.js');
const GatewayError = require('../helper/GatewayError.js');

/** { configuration, version } of a tool transformation runtime, for traces. */
const runtimeRef = (runtime) => runtime?.ref ? { configuration: runtime.ref.configuration, version: runtime.ref.version } : {};
const ForbiddenError = require('../helper/ForbiddenError.js');
const RequestContext = require('../helper/RequestContext.js');
const LlmCallPipeline = require('./llm/LlmCallPipeline.js');
const Money = require('./finops/Money.js');

// A2A loop control — see delegateTask(). Configurable via BEE_AI_MAX_HOPS;
// 10 is a generous depth for legitimate multi-agent delegation chains while
// still bounding a runaway A→B→A… loop to a small, fast-failing number of hops.
const MAX_HOPS = parseInt(process.env.BEE_AI_MAX_HOPS || '10', 10);

/**
 * Orchestrator — execution engine for AI agent orchestration.
 *
 * Handles all runtime concerns:
 *   - LLM calls via LlmProvider with full lifecycle trace emission
 *   - MCP tool execution with authorization check and trace
 *   - A2A task delegation with polling, usage accumulation, and trace
 *   - Approval gate management (create, approve, reject)
 *   - Observability via TraceRepository (Redis)
 *   - Input/output pipeline handler registration and execution
 *
 * Used by AiGateway as a facade — callers interact through AiGateway,
 * never with AgentOrchestrator directly.
 *
 * All dependencies are injected — no static coupling to infrastructure.
 */
module.exports = class Orchestrator extends EventEmitter {

    /**
     * @param {object} opts
     * @param {object} opts.llmProvider          - Routes LLM requests to registered adapters.
     * @param {object} opts.apiKeyRepository     - Resolves API keys per username/adapter.
     * @param {object} opts.traceRepository      - Persists trace entries (Redis).
     * @param {object} opts.approvalRepository   - Persists pending approval entries (Redis).
     * @param {object} opts.agentGateway         - Routes A2A task delegation.
     * @param {object} opts.mcpGateway           - Routes MCP tool calls.
     * @param {object} opts.pipeline             - Configurable handler chain (sanitizer, toxicity, etc.).
     * @param {object} opts.messageParser        - Detects input-required responses from LLM output.
     * @param {object} [opts.authorizationService=null] - Optional. Enforces role-based access control.
     * @param {object} [opts.telemetry=null]     - Optional. ITelemetryAdapter — spans + metrics.
     * @param {object} [opts.secureDataGuard=null] - Optional. SecureDataGuard — PII/secrets protection on every
     *                                             LLM call. null = unchanged behaviour.
     */
    constructor({ llmProvider, apiKeyRepository, traceRepository, approvalRepository, agentGateway, mcpGateway, pipeline, messageParser, authorizationService = null, telemetry = null, secureDataGuard = null, llmCallPipeline = null, accessPolicy = null }) {
        super();
        this._llmProvider = llmProvider;
        this._apiKeyRepository = apiKeyRepository;
        this._traceRepository = traceRepository;
        this._approvalRepository = approvalRepository;
        this._agentGateway = agentGateway;
        this._mcpGateway = mcpGateway;
        this._pipeline = pipeline;
        this._messageParser = messageParser;
        this._authorizationService = authorizationService;
        // Tool/skill authorization (AccessPolicy): checked here before any trace, then the
        // core gateways are told it was (PREAUTHORIZED) so it doesn't run twice.
        this._accessPolicy = accessPolicy ?? (authorizationService ? new AccessPolicy({ authorizationService, telemetry }) : null);
        this._telemetry = telemetry;
        this._secureDataGuard = secureDataGuard;
        // Every LLM call (agent turn, /llm/call, OpenAI endpoint) goes through
        // this one pipeline: Secure Data, API key, provider, span and metrics.
        // Built from the same deps when not injected (tests, older wiring).
        this._llmCallPipeline = llmCallPipeline ?? new LlmCallPipeline({ llmProvider, apiKeyRepository, secureDataGuard, telemetry });
        // taskId → { span, startedAt } for the root `task.execute` span. Orchestrator
        // methods are invoked as independent async calls (no shared call stack across
        // turns), so the parent span for llm.call/tool.call/agent.delegate children has
        // to be looked up here rather than relied upon via ambient OTel context.
        this._taskSpans = new Map();
    }

    /**
     * Enables persistent storage for traces and approvals via Redis.
     *
     * @param {object} opts
     * @param {object} opts.redisConnection - Active Redis connection instance.
     */
    /**
     * MCP tool transformations: sendTask pins the caller's version in
     * the task's metadata and callTool translates names, arguments and results.
     * @param {import('./tools/ToolTransformationView.js')|null} view
     */
    setToolTransformationView(view) {
        this._toolTransformationView = view ?? null;
        return this;
    }

    setPersistConnections({ redisConnection }) {
        this._traceRepository.Connection = redisConnection;
        this._approvalRepository.Connection = redisConnection;
    }

    // ─── Pipeline ──────────────────────────────────────────────────────────────

    /**
     * Registers a pipeline handler by name.
     * Handlers are activated per-agent via the pipeline config set at register() time.
     *
     * @param {string} name    - Handler identifier. e.g. 'sanitizer', 'toxicity'
     * @param {object} handler - Object with handleInput() and/or handleOutput() methods.
     * @returns {this}
     */
    registerHandler(name, handler) {
        this._pipeline.register(name, handler);
        return this;
    }

    // ─── Agent Task ────────────────────────────────────────────────────────────

    /** Options telling the core gateways the call was already authorized here. @private */
    _preauthorized() {
        return this._accessPolicy ? { authorized: PREAUTHORIZED } : undefined;
    }

    /**
     * Sends a task to an agent. Enforces skill-level authorization if
     * AuthorizationService is configured, then runs the input and output
     * pipeline handlers defined in the agent's config.
     *
     * Caller roles and username are read from `metadata.origin` — never from
     * `payload.message.metadata`, which is client-supplied and must not be
     * trusted for authorization decisions.
     *
     * @param {string} agentName
     * @param {object} payload                         - A2A TaskSendParams { id?, message }
     * @param {object} payload.message
     * @param {object} [payload.message.metadata]
     * @param {string} [payload.message.metadata.skill] - Skill to invoke. Defaults to ''.
     * @param {object}   [metadata={}]              - Trusted caller metadata (resolved by the
     *                                                adapter from the JWT/session context).
     * @param {string[]} [metadata.origin.roles=[]]    - Caller roles used for skill authorization.
     * @param {string}   [metadata.origin.username]    - Caller username.
     * @returns {Promise<object>} Task (state: submitted)
     * @throws {Error} If no role in `metadata.origin.roles` is authorized to execute the skill.
     * @throws {Error} If the input or output pipeline blocks the request.
     */
    async sendTask(agentName, payload, metadata = {}) {
        const roles = metadata?.origin?.roles || [];
        const username = metadata?.origin?.username;
        const skill = payload.message?.metadata?.skill || '';

        await this._accessPolicy?.requireSkill(agentName, skill, metadata, { action: 'sendTask' });

        const card = await this._agentGateway.getCard(agentName, metadata).catch(() => null);
        const pipelineConfig = card?.metadata?.pipeline || {};
        const context = this._pipeline.buildContext({
            agentName, skill, roles, username, taskId: payload.taskId, message: payload.message
        });

        if (pipelineConfig.input?.length) {
            await this._pipeline.runInput(pipelineConfig.input, context);
            if (context.blocked) {
                throw new Error(`[AgentOrchestrator] Input blocked: ${context.blockReason}`);
            }
        }

        // Overwrite with the trusted roles/username before forwarding downstream —
        // the remote agent (e.g. AgentServer) does its own tool-level filtering off
        // payload.message.metadata and must not see whatever the original,
        // untrusted payload claimed.
        // The task's tool transformation version is pinned here, for all its turns and sub-tasks
        //: its LLM keeps the tool names it started with even if
        // the Tenant's assignment changes meanwhile. Overwrites whatever the payload claimed.
        const pinned = this._toolTransformationView
            ? { toolTransformation: await this._toolTransformationView.pinFor(metadata) }
            : {};
        const securedPayload = {
            ...payload,
            message: { ...payload.message, metadata: { ...payload.message?.metadata, roles, username, ...pinned } }
        };

        const response = await this._agentGateway.sendTask(agentName, securedPayload, metadata, this._preauthorized());

        if (pipelineConfig.output?.length) {
            context.response = response.artifacts?.[0]?.parts?.[0]?.text
                || response.status?.message
                || null;
            await this._pipeline.runOutput(pipelineConfig.output, context);
            if (context.blocked) {
                throw new Error(`[AgentOrchestrator] Output blocked: ${context.blockReason}`);
            }
        }

        return response;
    }

    // ─── LLM ───────────────────────────────────────────────────────────────────

    /**
     * Registers an LLM adapter with the underlying LlmProvider.
     * Open/closed extension point: adds a new provider (e.g. one packaged and
     * versioned outside this repo) without modifying AiGatewayBuilder.js.
     *
     * @param {object} adapter - Adapter instance. See LlmProvider.register().
     * @returns {this}
     */
    registerLlmAdapter(adapter) {
        this._llmProvider.register(adapter);
        return this;
    }

    /**
     * Sends a request to the LLM and records all lifecycle trace entries.
     *
     * Trace entries emitted per call:
     *   task_start     — first turn only (opts.isFirstTurn = true)
     *   llm_call       — before every LLM request
     *   llm_response   — after every LLM response
     *   completed      — when stopReason is 'end_turn'
     *   input_required — when the LLM response is detected as an input-required question
     *   error          — on unexpected failure (re-throws after tracing)
     *
     * Input-required detection: if stopReason is 'end_turn' and the message parser
     * identifies the text as a question, stopReason is elevated to 'input_required'
     * and response.question is set.
     *
     * @param {string} taskId
     * @param {object} request  - OpenAI-format LLM request (see LlmProvider inputSchema).
     * @param {object} [opts]
     * @param {boolean} [opts.isFirstTurn=false] - If true, emits task_start trace before the call.
     * @param {object}  [opts.taskContext={}]    - { agentName, skill, username, roles } for task_start trace.
     * @param {number}  [opts.turns=0]           - Current turn count (included in completed trace).
     * @returns {Promise<object>} Normalized LLM response (see LlmProvider outputSchema).
     */
    async send(taskId, request, opts = {}, metadata = {}) {
        const { isFirstTurn = false, taskContext = {}, turns = 0 } = opts;

        try {
            if (isFirstTurn) {
                await this._addTrace(taskId, 'task_start', taskContext);
                // metadata.traceparent is only ever set when this
                // task was created by delegateTask() on another task's behalf — it lets
                // this root span join the delegating task's trace instead of starting a
                // new, unrelated one, even though the two tasks run as separate async
                // invocations (and possibly separate processes/pods) with no shared
                // OTel context to inherit from.
                this._startTaskSpan(taskId, taskContext, metadata?.traceparent);
            }

            await this._addTrace(taskId, 'llm_call', {
                turn: request.turn,
                messageCount: request.messages?.length,
                tools: request.tools?.map(t => t.function?.name),
                metadata: metadata
            });

            // The llm.call span (child of the task's root span) and the llm.* metrics
            // are recorded by LlmCallPipeline, same as for /llm/call and /v1/*.
            const { response, redactedResponse } = await this._llmCallPipeline.execute(request, metadata, {
                route: 'a2a.turn',
                taskId,
                // Delegated sub-tasks carry their tree's root (set by delegateTask) — task budgets count on it.
                rootTaskId: taskContext.metadata?.rootTaskId ?? metadata?.rootTaskId ?? taskId,
                agentName: taskContext.agentName ?? null,
                parentSpan: this._taskSpans.get(taskId)?.span ?? null,
                transformResponse: (res) => {
                    if (res.stopReason === 'end_turn' && res.message) {
                        const question = this._detectInputRequired(res.message);
                        if (question) {
                            res.stopReason = 'input_required';
                            res.question = question;
                        }
                    }
                },
            });

            await this._addTrace(taskId, 'llm_response', {
                turn: request.turn,
                message: redactedResponse.message,
                stopReason: response.stopReason,
                usage: response.usage,
                latency: response.latency
            });

            if (response.stopReason === 'end_turn') {
                await this._addTrace(taskId, 'completed', { turns });
                this._endTaskSpan(taskId, { status: 'OK', outcome: 'completed' });
            } else if (response.stopReason === 'input_required') {
                // The question shown to the caller is restored (real values); the trace keeps the protected one.
                const tracedQuestion = this._secureDataGuard
                    ? (this._detectInputRequired(redactedResponse.message) ?? null)
                    : response.question;
                await this._addTrace(taskId, 'input_required', { question: tracedQuestion });
                this._endTaskSpan(taskId, { status: 'OK', outcome: 'input_required' });
            } else if (response.stopReason === 'max_tokens' || response.stopReason === 'content_filter') {
                // A reply cut by the token limit or filtered by the provider ends the task too: same
                // 'completed' trace (with the reason) and the task span is closed, not left open.
                await this._addTrace(taskId, 'completed', { turns, stopReason: response.stopReason });
                this._endTaskSpan(taskId, { status: 'OK', outcome: response.stopReason });
            }

            return response;

        } catch (err) {
            if (err?.code === 'TASK_BUDGET_EXCEEDED') await this._addTrace(taskId, 'task_budget_exceeded', { ...err.details, message: err.message });
            await this._addTrace(taskId, 'error', { message: err.message, stack: err.stack });
            this._endTaskSpan(taskId, { status: 'ERROR', outcome: 'error', error: err });
            throw err;
        }
    }

    /**
     * Resolves the API key for the given LLM identity and dispatches the request
     * to the LLM provider. This is the raw transport layer — no tracing, no
     * input-required detection. Use send() when lifecycle traces are needed.
     *
     * The authenticated caller's username (metadata.origin.username, e.g. from
     * AuthenticationAccountApiKeyAdapter or JWT auth) takes precedence over the
     * client-declared request.llm.username — an authenticated identity must
     * never be overridable by request-body content. request.llm.username is
     * only a fallback for open/no-auth deployments.
     *
     * @param {object} request              - OpenAI-format LLM request.
     * @param {string} [request.llm.username] - Fallback username when there's no authenticated identity.
     * @param {string} [request.llm.id]       - Adapter ID used to look up the API key.
     * @param {object} [metadata={}]
     * @param {object} [opts={}]
     * @param {boolean} [opts.debug=false] - Attach `secureDataDebug` to the response: the request as
     *   received, as sent to the provider (Secure Data applied), the provider's raw response and the
     *   response returned to the caller. Callers must gate it (AiGateway does, via
     *   SecureDataPolicyService.debugAllowed): the raw response is what output rules hide.
     * @param {boolean} [opts.withCost=false] - Attach `cost: { costUsd, costMicroUsd, costNanoUsd, priceVersion }`:
     *   the call's cost as priced by CostStage (all null when the model has no price).
     *   Not sensitive, so it needs no Secure Data permission; implied by `debug`.
     * @returns {Promise<object>} Raw LLM response from the provider.
     */
    async llmCall(request, metadata = {}, { debug = false, withCost = false, route = 'llm.call', cache = null, served = null } = {}) {
        const { response, protectedRequest, providerResponse, context } = await this._llmCallPipeline.execute(request, metadata, { route, cache, served });
        if (!debug && !withCost) return response;
        const costNanoUsd = Money.nanoOf(context);
        const cost = { costUsd: Money.usdFromNano(costNanoUsd), costMicroUsd: Money.microFromNano(costNanoUsd), costNanoUsd, priceVersion: context?.priceVersion ?? null };
        if (!debug) return { ...response, cost };
        return {
            ...response,
            cost,
            secureDataDebug: {
                available: true,
                originalRequest: request,
                protectedRequest,
                providerResponse,
                clientResponse: response,
            },
        };
    }

    /**
     * Streaming llmCall(): same Secure Data protection, API key resolution
     * (per user / Tenant) and LlmProvider checks (validation, circuit breaker,
     * rate limit), but the reply is yielded as it is generated.
     *
     * Everything that can reject the call — a BLOCK rule, a required filter
     * down, a missing API key, an open circuit, the rate limit — throws before
     * the first event, so transports can still answer with a plain HTTP error.
     *
     * @param {object} request - Same as llmCall().
     * @param {object} [metadata={}]
     * @returns {Promise<AsyncGenerator<{ type: 'text', text: string } | { type: 'tool_call_delta', index: number, id?: string, name?: string, arguments: string } | { type: 'done', response: object }>>}
     *   Text is already restored (real values back, output rules applied); the
     *   final `done.response` is what llmCall() would have returned, with
     *   `message` equal to the concatenated text.
     */
    async llmStream(request, metadata = {}, { route = 'llm.stream', cache = null, served = null } = {}) {
        return this._llmCallPipeline.stream(request, metadata, { route, cache, served });
    }

    /** Embeddings through the same pipeline (POST /v1/embeddings). @returns {Promise<{ data, usage, latency }>} */
    async llmEmbed(request, metadata = {}, { route = 'openai.embeddings' } = {}) {
        const { response } = await this._llmCallPipeline.embed(request, metadata, { route });
        return response;
    }

    /** Image generation through the same pipeline (POST /v1/images/generations). @returns {Promise<{ data, usage, latency }>} */
    async llmSpeak(request, metadata = {}) {
        const { response } = await this._llmCallPipeline.speak(request, metadata, { route: 'openai.audio.speech' });
        return response;
    }

    async llmGenerateImage(request, metadata = {}) {
        const { response } = await this._llmCallPipeline.generateImage(request, metadata, { route: 'openai.images' });
        return response;
    }

    /**
     * llmCall() plus the protected ("redacted") request/response — the only
     * versions traces and telemetry may record when Secure Data is active.
     *
     * With a SecureDataGuard: protect() runs first (a BLOCK never decrypts an
     * API key nor spends rate limit), the provider receives the protected
     * request, and restore() puts the real values back in the response
     * (message and toolCalls[].input) before returning it.
     *
     * @param {object} request
     * @param {object} [metadata={}]
     * @param {string|null} [taskId=null] - Scopes the Secure Data vault so
     *   substitutes stay consistent across the turns of a task.
     * @returns {Promise<{ response: object, redactedRequest: object, redactedResponse: object,
     *   protectedRequest: object, providerResponse: object }>} protectedRequest / providerResponse —
     *   exactly what was sent to / received from the provider (debug view only).
     */
    async _llmCallGuarded(request, metadata = {}, taskId = null) {
        return this._llmCallPipeline.execute(request, metadata, { route: 'llm.call', taskId });
    }

    /** @returns {LlmCallPipeline} The pipeline every LLM call goes through (stages are added here). */
    get llmCallPipeline() {
        return this._llmCallPipeline;
    }

    /**
     * Lists the descriptor cards of every registered LLM adapter.
     * @param {string[]|null} [domains] - Caller's Tenant.domains, already
     *   resolved by AiGateway.llmListProviders() (see TenantDomainResolver).
     *   null/empty means "don't filter".
     * @returns {object[]}
     */
    llmListProviders(domains = null) {
        return this._llmProvider.listCards(domains);
    }

    /**
     * Returns the descriptor card for a single LLM adapter.
     * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
     * @returns {object}
     */
    llmGetCard(id) {
        return this._llmProvider.getCard(id);
    }

    /**
     * Lists the models associated with a single LLM adapter.
     * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
     * @returns {object[]}
     */
    llmListModels(id) {
        return this._llmProvider.listModels(id);
    }

    /**
     * Resolves the LLM of a model (card or added at runtime), see LlmProvider.resolveModel().
     * @param {string} model
     * @param {string[]|null} [domains] - Caller's Tenant.domains, already resolved by AiGateway.
     * @returns {{ id, adapterId, providerModel }|null}
     */
    llmResolveModel(model, domains = null) {
        return this._llmProvider.resolveModel(model, domains);
    }

    /**
     * Every model of every LLM visible to the caller.
     * @param {string[]|null} [domains] - Caller's Tenant.domains, already resolved by AiGateway.
     * @returns {{ id, adapterId }[]}
     */
    llmListAllModels(domains = null) {
        return this._llmProvider.listAllModels(domains);
    }

    // ─── MCP ───────────────────────────────────────────────────────────────────

    /**
     * Calls an MCP tool and records mcp_call / mcp_result / mcp_error trace entries.
     * Enforces tool-level authorization if AuthorizationService is configured.
     *
     * @param {string} taskId
     * @param {string} toolName  - MCP tool name (with prefix if applicable).
     * @param {object} [args={}]
     * @param {object}   [metadata={}]              - Trusted caller metadata (resolved by the
     *                                                adapter from the JWT/session context).
     *
     * @param {string[]} [metadata.origin.roles=[]]    - Caller roles used for the authorization check.
     * @returns {Promise<{ content: any, isError: boolean }>}
     * @throws {Error} If no role in `metadata.origin.roles` is authorized to call the tool.
     */
    async callTool(taskId, toolName, args = {}, metadata = {}) {
        // Tool transformation: the LLM calls the name its
        // Tenant sees; everything below — RBAC, policies, limits, traces' `tool` — uses the original.
        const view = this._toolTransformationView;
        const runtime = view ? await view.runtime(metadata) : null;
        if (runtime) {
            const exposedAs = toolName;
            const original = runtime.resolveCall(toolName);
            if (!original) throw new GatewayError(404, 'TOOL_NOT_FOUND', `Tool "${toolName}" not found`);
            await this._accessPolicy?.requireTool(original, metadata, { action: 'callTool' });
            let call;
            try {
                call = await view.prepare(runtime, exposedAs, args);
            } catch (err) {
                await this._addTrace(taskId, 'mcp_error', { tool: original, error: err.message, transformation: { ...runtimeRef(runtime), exposedAs }, input: args });
                throw err;
            }
            if (call.staleFirstSeen) {
                await this._addTrace(taskId, 'tool_transformation_stale', { tool: original, ...call.transformation });
            }
            return this._callTool(taskId, call.originalName, call.originalArgs, metadata, { view, call, llmInput: args });
        }
        await this._accessPolicy?.requireTool(toolName, metadata, { action: 'callTool' });
        return this._callTool(taskId, toolName, args, metadata);
    }

    async _callTool(taskId, toolName, args, metadata, transformed = null) {
        const transformation = transformed?.call?.transformation ?? null;
        // Resolved once and reused across mcp_call/mcp_result/mcp_error — the
        // transport actually used to reach the MCP server (e.g.
        // 'websocket-reverse'), which `metadata.host` (see IdentityResolver)
        // can never show: `host` only describes the
        // INBOUND connection that called INTO ai-gateway to trigger this tool
        // call, not the OUTBOUND connection ai-gateway then used to reach the
        // MCP server — two independent hops. Never lets a lookup failure break
        // the actual tool call.
        const mcpConnection = await this._resolveToolConnectionInfo(toolName);
        // Printed directly to the console (not just the saved trace JSON) so
        // the transport actually used is visible live, without having to open
        // the saved log and hunt for `mcpConnection` — asked for explicitly
        // after the 'websocket-reverse' path was hard to confirm at a glance.
        log.info(`mcp_call → tool="${toolName}" connection="${mcpConnection?.name ?? 'unknown'}" transport="${mcpConnection?.transport ?? 'unknown'}"`);
        await this._addTrace(taskId, 'mcp_call', { tool: toolName, input: args, mcpConnection, metadata: metadata, ...(transformation ? { transformation, llmInput: transformed.llmInput } : {}) });

        const rootSpan = this._taskSpans.get(taskId)?.span;
        const toolSpan = this._telemetry?.startSpan('tool.call', { 'tool.name': toolName, 'task.id': taskId }, rootSpan);
        toolSpan?.setAttribute('tool.input', this._truncateForSpan(args));
        const startedAt = Date.now();

        // Forwarded to McpGateway so a `websocket-reverse` connection (the only
        // transport where "the tool call" is itself another process.) can carry it across the wire and open a child
        // span on the receiving side (GatewayClientBuilder._dispatchMcp) instead
        // of that hop staying dark. HTTP/WS MCP client transports ignore the
        // extra metadata field — no behavior change for them.
        const traceparent = toolSpan ? (this._telemetry?.getTraceParent(toolSpan) ?? null) : null;

        try {
            const raw = await this._mcpGateway.callTool(toolName, args, CallerCredentials.copy(metadata, { ...metadata, traceparent, toolScope: metadata?.toolScope ?? { id: `task:${metadata?.rootTaskId ?? taskId}` } }), this._preauthorized());
            let content = raw.content, isError = raw.isError, extra = {};
            if (transformation) {
                // The result the LLM gets is the mapped one; the original stays in the trace only.
                let mapped;
                try {
                    mapped = await transformed.view.result(transformed.call, raw);
                } catch (err) {
                    await this._addTrace(taskId, 'mcp_result', { tool: toolName, isError, content, mcpConnection, transformation });
                    throw err;
                }
                await this._addTrace(taskId, 'mcp_result', { tool: toolName, isError: !!mapped?.isError, content: mapped?.content, originalContent: content, mcpConnection, transformation });
                content = mapped?.content;
                isError = !!mapped?.isError;
                if (mapped?.upstream) extra.upstream = mapped.upstream;
                if (mapped?.structuredContent !== undefined) extra.structuredContent = mapped.structuredContent;
            } else {
                await this._addTrace(taskId, 'mcp_result', { tool: toolName, isError, content, mcpConnection });
            }

            toolSpan?.setAttribute('tool.is_error', !!isError);
            toolSpan?.setAttribute('tool.output', this._truncateForSpan(content));
            toolSpan?.setStatus(isError ? 'ERROR' : 'OK');
            toolSpan?.end();
            this._telemetry?.recordMetric('tool.call', 1, { toolName });
            this._telemetry?.recordMetric('tool.duration_ms', Date.now() - startedAt, { toolName });
            if (isError) this._telemetry?.recordMetric('tool.error', 1, { toolName });

            return { content, isError, ...extra };
        } catch (err) {
            await this._addTrace(taskId, 'mcp_error', { tool: toolName, error: err.message, mcpConnection, ...(err instanceof UpstreamError ? { upstream: err.upstream } : {}) });

            toolSpan?.setAttribute('tool.output', this._truncateForSpan(err.message));
            toolSpan?.recordException(err);
            toolSpan?.setStatus('ERROR');
            toolSpan?.end();
            this._telemetry?.recordMetric('tool.call', 1, { toolName });
            this._telemetry?.recordMetric('tool.error', 1, { toolName });
            this._telemetry?.recordMetric('tool.duration_ms', Date.now() - startedAt, { toolName });

            // An upstream HTTP error (UpstreamError, see McpGateway.callTool) is
            // still a tool result for the agent loop — as before, the LLM gets
            // to see e.g. a 404 — but now carries `upstream` so the agent server
            // can stop the task on a 401 and surface it to its consumer
            // (AgentExecution), who then refreshes the token and calls again.
            if (err instanceof UpstreamError) {
                // errorMapping (tool transformation): a mapped status is a result the LLM can act on;
                // it keeps `upstream`, so an agent still stops on its abort statuses.
                const mapped = transformation ? await transformed.view.error(transformed.call, err) : null;
                if (mapped) {
                    await this._addTrace(taskId, 'mcp_result', { tool: toolName, isError: !!mapped.isError, content: mapped.content, mcpConnection, transformation, mappedFrom: err.upstream });
                    return { content: mapped.content, isError: !!mapped.isError, upstream: mapped.upstream };
                }
                return err.toToolResult();
            }
            throw err;
        }
    }

    /**
     * Resolves { name, transport } of the MCP connection a tool belongs to —
     * for trace visibility only (see callTool()'s mcp_call/mcp_result/mcp_error).
     * Swallows lookup failures (returns null) rather than letting a tracing
     * concern break the actual tool call.
     *
     * @param {string} toolName
     * @returns {Promise<{ name: string, transport: string|null }|null>}
     */
    async _resolveToolConnectionInfo(toolName) {
        try {
            const tool = await this._mcpGateway.getTool(toolName);
            const connectionName = tool?.annotations?.connection;
            if (!connectionName) return null;
            const connection = await this._mcpGateway.getConnection(connectionName);
            return { name: connectionName, transport: connection?.transport ?? null };
        } catch (_) {
            return null;
        }
    }

    // ─── A2A Delegation ────────────────────────────────────────────────────────

    /**
     * Delegates a task to a sub-agent and polls until it reaches a terminal state.
     * Records agent_call (before polling) and a2a_result (after completion) trace entries.
     * Returns the delegated task's token usage so the caller can fold it into its
     * own running total — this call crosses an RPC boundary (this Orchestrator runs
     * in the gateway process, the caller in the agent-server process), so usage can
     * only travel back through the return value, never through a shared reference.
     *
     * Terminal states: completed | failed | cancelled | input-required
     *
     * @param {object} opts
     * @param {string}  opts.parentTaskId         - Parent task ID for trace correlation.
     * @param {string}  opts.agentName            - Target agent name.
     * @param {string}  opts.skill                - Skill to invoke on the target agent.
     * @param {string}  opts.instruction          - Text instruction for the agent.
     * @param {object}  [opts.data={}]            - Structured data to attach alongside the instruction.
     * @param {object}  [opts.metadata={}]        - A2A metadata.
     * @param {number}  [opts.timeout=300000]     - Max wait time in ms before throwing a timeout error.
     * @returns {Promise<{ artifact: string, isError: boolean, usage: { inputTokens: number, outputTokens: number } }>}
     * @throws {Error} If the roles are not authorized to delegate to the skill.
     * @throws {Error} If polling exceeds the timeout.
     */
    async delegateTask({ parentTaskId, agentName, skill, instruction, data = {}, metadata = {}, timeout = 300000 }) {
        const roles = metadata?.origin?.roles || [];
        const username = metadata?.origin?.username;
        const sessionId = metadata?.sessionId ?? metadata?.origin?.sessionId ?? null;

        // A2A loop control — every delegation is one more hop. metadata.hopCount
        // starts at 0 (see IdentityResolver) and is propagated (incremented) below
        // into the sub-task's own metadata, so a delegation chain that loops back
        // on itself (A→B→A→…) fails fast instead of running until its own timeout.
        const hopCount = (metadata?.hopCount ?? 0) + 1;
        if (hopCount > MAX_HOPS) {
            this._telemetry?.recordMetric('hop_limit.exceeded', 1, { agentName, skill, hopCount });
            await this._addTrace(parentTaskId, 'hop_limit_exceeded', { agent: agentName, skill, hopCount, maxHops: MAX_HOPS });
            throw new Error(`[AgentOrchestrator] 429 Loop Limit Exceeded: hop count (${hopCount}) exceeds MAX_HOPS (${MAX_HOPS}) delegating to agent "${agentName}"`);
        }

        if (agentName && skill) await this._accessPolicy?.requireSkill(agentName, skill, metadata, { action: 'delegateTask' });

        const rootSpan = this._taskSpans.get(parentTaskId)?.span;
        const delegateSpan = this._telemetry?.startSpan('agent.delegate', {
            'agent.name': agentName, 'agent.skill': skill, 'task.id': parentTaskId,
        }, rootSpan);
        delegateSpan?.setAttribute('agent.delegate.instruction', this._truncateForSpan(instruction));
        if (Object.keys(data).length > 0) delegateSpan?.setAttribute('agent.delegate.data', this._truncateForSpan(data));
        // Forwarded in the sub-task's own metadata so its
        // task.execute root span — started later, from an unrelated async call,
        // possibly in a different process — joins this trace as delegateSpan's
        // child instead of starting a brand-new one.
        const traceparent = this._telemetry?.getTraceParent(delegateSpan) ?? null;

        const parts = [{ type: 'text', text: instruction }];
        if (Object.keys(data).length > 0) parts.push({ type: 'data', data });

        // Spread the parent task's metadata first so arbitrary caller fields
        // (conversationId, exchangeId, etc.) survive the delegation hop instead
        // of being dropped — same pattern as sendTask()'s securedPayload above.
        // The explicit fields below are recomputed for this hop and must win.
        const task = await this._agentGateway.sendTask(agentName, {
            message: {
                role: 'user',
                parts,
                metadata: { ...metadata, skill, agent: agentName, roles, username, sessionId, traceparent, hopCount, rootTaskId: metadata?.rootTaskId ?? parentTaskId }
            }
        }, CallerCredentials.copy(metadata, { ...metadata, hopCount }), agentName && skill ? this._preauthorized() : undefined);

        delegateSpan?.setAttribute('a2a.delegated_task_id', task.id);
        await this._addTrace(parentTaskId, 'agent_call', {
            agent: agentName, skill, instruction, delegatedTaskId: task.id, metadata: metadata
        });

        const terminal = ['completed', 'failed', 'cancelled', 'input-required'];
        const expiresAt = Date.now() + timeout;

        while (true) {
            if (Date.now() > expiresAt) {
                const timeoutErr = new Error(`[AgentOrchestrator] Delegation to "${agentName}" timed out after ${timeout}ms`);
                delegateSpan?.recordException(timeoutErr);
                delegateSpan?.setStatus('ERROR');
                delegateSpan?.end();
                this._telemetry?.recordMetric('agent.delegation', 1, { agentName, skill });
                throw timeoutErr;
            }
            await this._sleep(500);

            const result = await this._agentGateway.getTask(agentName, task.id);
            if (!terminal.includes(result.status?.state)) continue;

            // result.usage is the delegated sub-task's own cumulative usage (see
            // AgentExecution._addUsage) — forward cache tokens too, not just
            // inputTokens/outputTokens, or the delegate's real consumption gets
            // silently dropped right here, before it ever reaches the parent's
            // own accumulator.
            const usage = {
                inputTokens: result.usage?.inputTokens ?? 0,
                outputTokens: result.usage?.outputTokens ?? 0,
                cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
                cacheReadTokens: result.usage?.cacheReadTokens ?? 0
            };
            usage.total = usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;

            const isError = result.status.state === 'failed';
            const artifact = result.artifacts?.[0]?.parts?.[0]?.text
                || result.status?.message
                || 'Agent returned no result';

            delegateSpan?.setAttribute('a2a.state', result.status.state);
            delegateSpan?.setAttribute('agent.delegate.result', this._truncateForSpan(artifact));
            delegateSpan?.setStatus(isError ? 'ERROR' : 'OK');
            delegateSpan?.end();
            this._telemetry?.recordMetric('agent.delegation', 1, { agentName, skill });

            await this._addTrace(parentTaskId, 'a2a_result', {
                agent: agentName,
                skill,
                state: result.status.state,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheWriteTokens: usage.cacheWriteTokens,
                cacheReadTokens: usage.cacheReadTokens,
                isError,
                artifact
            });

            // A sub-task stopped by an upstream error (e.g. 401 on the propagated
            // token, see AgentExecution) hands it up so the parent stops too and
            // its own consumer sees the same status.
            const upstream = isError ? result.status?.error?.upstream ?? null : null;
            return { artifact, isError, usage, ...(upstream ? { upstream } : {}) };
        }
    }

    // ─── Approval Gate ─────────────────────────────────────────────────────────

    /**
     * Returns all pending approvals for a given approver role.
     *
     * @param {string} approvedBy - Approver role name.
     * @returns {Promise<object[]>}
     */
    async getPendingApprovals(approvedBy, metadata = {}) {
        return this._approvalRepository.listPending(approvedBy);
    }

    /**
     * Returns a specific approval entry by ID.
     *
     * @param {string} approvalId
     * @returns {Promise<object|null>}
     */
    async getApproval(approvalId, metadata = {}) {
        return this._approvalRepository.get(approvalId);
    }

    /**
     * Approves a pending task approval and records an approval_granted trace entry.
     *
     * @param {string} approvalId  - Approval entry ID.
     * @param {string} reviewedBy  - Reviewer identity.
     * @param {string} [reviewNote=''] - Optional reviewer note.
     * @returns {Promise<object>} Updated approval entry.
     * @throws {Error} If the approval is not found or is not in pending state.
     */
    async approveTask(approvalId, reviewedBy, reviewNote = '', metadata = {}) {
        const approval = await this._approvalRepository.get(approvalId);
        if (!approval) throw new Error(`Approval "${approvalId}" not found`);
        if (approval.status !== 'pending') throw new Error(`Approval "${approvalId}" is already ${approval.status}`);

        const updated = await this._approvalRepository.update(approvalId, { status: 'approved', reviewedBy, reviewNote });
        await this._addTrace(approval.taskId, 'approval_granted', { approvalId, reviewedBy, reviewNote, approvedBy: approval.approvedBy });
        this._taskSpans.get(approval.taskId)?.span?.addEvent('approval.granted', { approvalId, reviewedBy });
        return updated;
    }

    /**
     * Rejects a pending task approval and records an approval_rejected trace entry.
     *
     * @param {string} approvalId  - Approval entry ID.
     * @param {string} reviewedBy  - Reviewer identity.
     * @param {string} [reviewNote=''] - Optional reviewer note.
     * @returns {Promise<object>} Updated approval entry.
     * @throws {Error} If the approval is not found or is not in pending state.
     */
    async rejectTask(approvalId, reviewedBy, reviewNote = '', metadata = {}) {
        const approval = await this._approvalRepository.get(approvalId);
        if (!approval) throw new Error(`Approval "${approvalId}" not found`);
        if (approval.status !== 'pending') throw new Error(`Approval "${approvalId}" is already ${approval.status}`);

        const updated = await this._approvalRepository.update(approvalId, { status: 'rejected', reviewedBy, reviewNote });
        await this._addTrace(approval.taskId, 'approval_rejected', { approvalId, reviewedBy, reviewNote, approvedBy: approval.approvedBy });
        this._taskSpans.get(approval.taskId)?.span?.addEvent('approval.rejected', { approvalId, reviewedBy });
        return updated;
    }

    // ─── Trace ─────────────────────────────────────────────────────────────────

    /**
     * Appends a custom trace entry for a task. Public alias for _addTrace.
     *
     * @param {string} taskId
     * @param {string} type  - Trace entry type.
     * @param {object} data  - Trace entry payload.
     */
    async addTrace(taskId, type, data) {
        return this._addTrace(taskId, type, data);
    }

    /**
     * Returns all trace entries for a task in chronological order.
     *
     * @param {string} taskId
     * @returns {Promise<object[]>}
     */
    async getTrace(taskId, metadata = {}) {
        return this._traceRepository.get(taskId);
    }

    /**
     * Returns the full delegation tree for a task: its own trace entries plus,
     * for every `agent_call` entry, a nested `trace` field holding the same
     * structure recursively built for its `delegatedTaskId`.
     *
     * `_visited` guards against a task ever delegating (directly or through
     * descendants) back to itself, which would otherwise recurse forever.
     *
     * @param {string} taskId
     * @param {object} [metadata={}]
     * @param {Set<string>} [_visited]
     * @returns {Promise<object[]>}
     */
    async getTraceComplete(taskId, metadata = {}, _visited = new Set()) {
        if (_visited.has(taskId)) return [];
        _visited.add(taskId);

        const entries = await this._traceRepository.get(taskId);
        return Promise.all(entries.map(async (entry) => {
            const delegatedTaskId = entry.data?.delegatedTaskId;
            if (entry.type !== 'agent_call' || !delegatedTaskId) return entry;
            return { ...entry, trace: await this.getTraceComplete(delegatedTaskId, metadata, _visited) };
        }));
    }

    /**
     * Deletes all trace entries for a task.
     *
     * @param {string} taskId
     * @returns {Promise<void>}
     */
    async deleteTrace(taskId, metadata = {}) {
        return this._traceRepository.delete(taskId);
    }

    // ─── Private helpers ───────────────────────────────────────────────────────

    /**
     * Appends a trace entry to the repository and emits a 'trace' event.
     * Failures are silently swallowed to avoid disrupting the main execution flow.
     *
     * @param {string} taskId
     * @param {string} type
     * @param {object} data
     */
    async _addTrace(taskId, type, data) {
        if (!taskId) return;
        const enrichedData = this._withCorrelationId(this._withOtelTraceId(taskId, data));
        await this._traceRepository.add(taskId, type, enrichedData).catch(() => { });
        this.emit('trace', { taskId, type, data: enrichedData });
    }

    /**
     * Adds the current request's `correlationId` (RequestContext) to a trace
     * entry's data, so a business trace event can be found from a log line or
     * an X-Request-Id. No-op outside a request or when the data already has one.
     * @param {object} data
     * @returns {object}
     */
    _withCorrelationId(data) {
        const correlationId = RequestContext.correlationId();
        if (!correlationId || data?.correlationId) return data;
        return { ...data, correlationId };
    }

    /**
     * Adds `otelTraceId` to a trace entry's data when a `task.execute` span
     * exists for this taskId — cross-references the business trace
     * (TraceRepository, what `a2aGetTrace`/the UI shows) with the technical
     * OTel trace shown in Jaeger/Tempo, without changing TraceRepository's
     * flat event-list storage model.
     * No-op (returns `data` unchanged) without telemetry or an active span.
     *
     * @param {string} taskId
     * @param {object} data
     * @returns {object}
     */
    _withOtelTraceId(taskId, data) {
        const span = this._taskSpans.get(taskId)?.span;
        if (!span) return data;
        const traceparent = this._telemetry?.getTraceParent(span);
        // traceparent format: `{version}-{traceId}-{spanId}-{flags}`.
        const otelTraceId = traceparent ? traceparent.split('-')[1] : null;
        return otelTraceId ? { ...data, otelTraceId } : data;
    }

    /**
     * Starts the root `task.execute` span for a task and records it in
     * `_taskSpans`, keyed by taskId, so later calls (llm_call/mcp_call/agent_call —
     * each an independent async invocation, not a nested call under this one) can
     * look it up and attach their own span as a child of it. No-op without telemetry.
     *
     * @param {string} taskId
     * @param {object} taskContext - { agentName, skill, username, roles, metadata }
     * @param {string} [parentTraceParent] - W3C traceparent string received from a
     *                                delegating task's metadata . When present, this span joins that
     *                                trace as a child of the delegating `agent.delegate`
     *                                span instead of starting a new, unrelated trace.
     */
    _startTaskSpan(taskId, taskContext, parentTraceParent = null) {
        if (!taskId) return;
        const span = this._telemetry?.startSpan('task.execute', {
            'agent.name': taskContext.agentName,
            'task.skill': taskContext.skill,
            'task.id': taskId,
            'origin.username': taskContext.username,
            // metadata.exchangeId/sessionId
            //  ride as-is on the task doc — tagging them here lets
            // Jaeger search by exchange.id/session.id the same way it already does
            // by task.id. Read from the raw
            // taskContext.metadata, not metadata.origin.sessionId — origin isn't
            // resolved yet at task_start time (origin.sessionId is still null here).
            ...(taskContext.metadata?.exchangeId ? { 'exchange.id': taskContext.metadata.exchangeId } : {}),
            ...(taskContext.metadata?.sessionId ? { 'session.id': taskContext.metadata.sessionId } : {}),
        }, parentTraceParent);
        if (span) this._taskSpans.set(taskId, {
            span, startedAt: Date.now(), agentName: taskContext.agentName, skill: taskContext.skill,
        });
    }

    /**
     * Ends the root `task.execute` span for a task (if one was started) and
     * removes it from `_taskSpans`. Safe to call even if telemetry is disabled
     * or the task was never registered.
     *
     * @param {string} taskId
     * @param {object} opts
     * @param {'OK'|'ERROR'} opts.status
     * @param {string} opts.outcome - 'completed' | 'input_required' | 'error'
     * @param {Error}  [opts.error]
     */
    _endTaskSpan(taskId, { status, outcome, error } = {}) {
        const entry = this._taskSpans.get(taskId);
        if (!entry) return;
        entry.span.setAttribute('task.outcome', outcome);
        entry.span.setAttribute('task.duration_ms', Date.now() - entry.startedAt);
        if (error) entry.span.recordException(error);
        entry.span.setStatus(status);
        entry.span.end();
        this._telemetry?.recordMetric('task.duration_ms', Date.now() - entry.startedAt, { agentName: entry.agentName, skill: entry.skill, outcome });
        this._taskSpans.delete(taskId);
    }

    /**
     * Serializes an arbitrary value (request/response payload — messages,
     * tool args, tool output, delegation instruction/result) into a string
     * safe to set as a span attribute in Tempo/Grafana. OTel attributes must
     * be a primitive or array of primitives — a plain object/array has to be
     * JSON-stringified first. Truncated to a conservative size: this rides
     * alongside every OTLP export batch, and unlike TraceRepository (whose
     * entries are read one task at a time via getTrace()), this lands in a
     * shared observability backend where an unbounded attribute can bloat
     * every export.
     *
     * @param {*} value
     * @param {number} [max=4000]
     * @returns {string}
     */
    _truncateForSpan(value, max = 4000) {
        let str;
        try {
            str = typeof value === 'string' ? value : JSON.stringify(value);
        } catch {
            str = String(value);
        }
        if (str === undefined) return '';
        return str.length > max ? `${str.slice(0, max)}…[truncated ${str.length - max} chars]` : str;
    }

    /**
     * Parses an LLM message and returns the question if the response is input-required.
     * Returns null if the message is a normal end-turn reply.
     *
     * @param {string} message - LLM text response.
     * @returns {string|null}
     */
    _detectInputRequired(message) {
        if (!message || !this._messageParser) return null;
        try {
            // MessageParser.parse() returns a wrapper ({ success, data, raw }),
            // not the parsed value itself — the input-required shape lives at
            // .data, not at the top level. A non-string message (already an
            // object) IS the parsed value directly, with no wrapper to unwrap.
            const parsed = typeof message === 'string'
                ? (this._messageParser.parse(message, 'json').data)
                : message;
            if (parsed?.status === 'input-required' && parsed?.question) return parsed.question;
        } catch { /* not JSON — normal end-turn reply */ }
        return null;
    }

    /**
     * Resolves after the given number of milliseconds.
     * Used to introduce polling intervals in delegateTask.
     *
     * @param {number} ms - Duration in milliseconds.
     * @returns {Promise<void>}
     */
    _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
};