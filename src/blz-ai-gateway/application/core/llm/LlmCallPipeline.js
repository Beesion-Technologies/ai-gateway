// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const CallContext = require('./CallContext.js');
const UsageTags = require('../usage/UsageTags.js');
const DataUriRedactor = require('../../helper/DataUriRedactor.js');
const { modelAllowed, unsatisfiable: residencyUnsatisfiable } = require('../residency/Residency.js');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy.js');
const ResponseCacheService = require('../cache/ResponseCacheService.js');
const RequestContext = require('../../helper/RequestContext.js');
const GatewayError = require('../../helper/GatewayError.js');
const log = require('../../helper/Log.js').get('LlmCallPipeline');

const SPAN_TEXT_LIMIT = 4000;

/**
 * LlmCallPipeline — the single path every LLM call goes through, whatever the
 * entry point: an agent turn (Orchestrator.send), POST /llm/call
 * (Orchestrator.llmCall) or the OpenAI-compatible endpoint
 * (Orchestrator.llmCall / llmStream).
 *
 *   before stages → Secure Data protect → API key → LlmProvider.send/stream
 *                 → Secure Data restore → after stages
 *
 * and, around it, the `llm.call` span and the llm.* metrics — which used to
 * exist only on the agent path. Later phases (usage records, quotas, routing,
 * cache, guardrails) plug in as stages instead of editing Orchestrator: a
 * stage is `{ name, before?(ctx), after?(ctx), onError?(ctx, err) }`.
 * `before`/`after` may throw to reject the call; `onError` must not.
 *
 * Content (prompt/completion) is recorded on spans only for the routes in
 * `captureContentRoutes` (default: agent turns, as before), and with Secure
 * Data active only in its protected form.
 *
 *
 */
module.exports = class LlmCallPipeline {

    /**
     * @param {object} deps
     * @param {object} deps.llmProvider       - LlmProvider (send/stream).
     * @param {object} deps.apiKeyRepository  - getApiKey(username, adapterId).
     * @param {object} [deps.secureDataGuard]  - SecureDataGuard, or null when not built.
     * @param {object} [deps.telemetry]        - ITelemetryAdapter, or null.
     * @param {object[]} [deps.stages=[]]      - Ordered stages (see class doc).
     * @param {string[]} [deps.captureContentRoutes=['a2a.turn']]
     */
    constructor({ llmProvider, apiKeyRepository, secureDataGuard = null, telemetry = null, stages = [], captureContentRoutes = ['a2a.turn'], retryPolicy = null, sleep = null }) {
        // Retries and timeouts of the provider call (routing.defaults / routing.policies).
        this._retryPolicy = retryPolicy ?? new LlmRetryPolicy();
        this._sleep = sleep ?? ((ms) => new Promise(r => setTimeout(r, ms)));
        this._llmProvider = llmProvider;
        this._apiKeyRepository = apiKeyRepository;
        this._secureDataGuard = secureDataGuard;
        this._telemetry = telemetry;
        this._stages = [...stages];
        this._captureContentRoutes = new Set(captureContentRoutes);
    }

    /** Model router (virtual models): decides which provider errors fall back to the next candidate. */
    setRouter(router) {
        this._router = router;
        return this;
    }

    /**
     * Runs `call(request, apiKey)` against each candidate of a virtual model in order
     * (RouterStage set ctx.candidates), moving on when the router allows it for the
     * error; a plain call has a single implicit candidate. The API key is resolved per
     * candidate (each LLM has its own). @private
     */
    async _withCandidates(ctx, protectedRequest, call) {
        const candidates = ctx.candidates?.length ? ctx.candidates : [null];
        for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i];
            const hasNext = i < candidates.length - 1;
            const request = candidate ? { ...protectedRequest, llm: { ...protectedRequest.llm, id: candidate.adapterId, model: candidate.model } } : protectedRequest;
            if (candidate) { ctx.adapterId = candidate.adapterId; ctx.model = candidate.model; }
            let key;
            try {
                key = await this._resolveKey(ctx, request);
            } catch (err) {
                if (candidate && hasNext && this._router?.fallbackAllowed(ctx.virtualModel, err, 'no_api_key')) {
                    this._onFallback(ctx, candidate, candidates[i + 1], err, 'no_api_key');
                    continue;
                }
                throw err;
            }
            try {
                // Tenant LLM limits (TenantLlmLimiter): per candidate, now that its LLM and model are known.
                ctx.tenantLlmReservation = await this._tenantLlmLimiter?.take(ctx, request) ?? null;
                return await call(request, key);
            } catch (err) {
                this._refundTenantLlm(ctx);
                if (candidate && hasNext && this._router?.fallbackAllowed(ctx.virtualModel, err)) {
                    this._onFallback(ctx, candidate, candidates[i + 1], err);
                    continue;
                }
                throw err;
            }
        }
        throw new Error('[LlmCallPipeline] no candidate'); // unreachable: the last candidate rethrows
    }

    _onFallback(ctx, from, to, err, category = null) {
        ctx.fallbackFrom = ctx.fallbackFrom ?? from.model;
        ctx.fallbacks = (ctx.fallbacks ?? 0) + 1;
        log.warn(`virtual model "${ctx.virtualModel}": ${from.adapterId}/${from.model} failed (${category ?? err.code ?? err.message}) → falling back to ${to.adapterId}/${to.model}`);
        try {
            this._telemetry?.recordMetric('llm.fallbacks', 1, { from: from.model, to: to.model, error_code: String(category ?? err.code ?? 'Error') });
            this._eventBus?.emit('gateway.llm.fallback', { virtualModel: ctx.virtualModel, from, to, reason: category ?? err.code ?? null, correlationId: ctx.correlationId });
        } catch { /* never breaks the call */ }
    }

    /** Content guardrails (ContentGuard), or null. Runs after Secure Data protect, before restore. */
    setContentGuard(guard) {
        this._contentGuard = guard;
        return this;
    }

    async _guardRequest(ctx, request) {
        return this._contentGuard ? this._contentGuard.guardRequest(ctx, request) : request;
    }

    async _guardResponse(ctx, response) {
        return this._contentGuard ? this._contentGuard.guardResponse(ctx, response) : response;
    }

    /** Exact response cache (ResponseCacheService), or null. */
    setResponseCache(cache) {
        this._responseCache = cache;
        return this;
    }

    /**
     * Cache lookup with the protected request (null = the cache doesn't apply).
     * The status goes to ctx.cache (usage record, span) and to the caller's
     * `cacheControl.status` (X-Gateway-Cache response header). @private
     */
    async _cacheLookup(ctx, request, cacheControl) {
        if (!this._responseCache) return null;
        let entry = null;
        try {
            entry = await this._responseCache.lookup(ctx, request, cacheControl?.mode ?? 'use', { embed: (model, texts) => this._embedForCache(ctx, model, texts) });
        } catch (err) {
            log.warn(`response cache lookup failed: ${err.message}`);
        }
        ctx.cache = entry?.status ?? null;
        ctx.cacheScore = entry?.score ?? null;
        if (cacheControl) cacheControl.status = ctx.cache;
        return entry;
    }

    /**
     * Embeddings for the semantic cache: the configured embedding model, with the
     * caller's own key resolution (tenant keys apply). Its tokens are gateway
     * overhead: counted in the gateway.cache.embedding_tokens metric, not in the
     * call's usage record. @private
     */
    async _embedForCache(ctx, model, texts) {
        const target = this._llmProvider.resolveModel(model);
        if (!target || target.type !== 'embedding') throw new Error(`cache.semantic.embeddingModel "${model}" is not a registered embedding model`);
        const request = { llm: { id: target.adapterId, model: target.providerModel }, input: texts };
        const key = await this._resolveKey(ctx, request);
        const result = await this._llmProvider.embed(request, key.apiKey, { timeoutMs: 10000, keyRef: key.keyRef, ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}) });
        try { this._telemetry?.recordMetric('cache.embedding_tokens', result.usage?.inputTokens ?? 0, { model }); } catch { /* never breaks the call */ }
        return result.data.sort((a, b) => a.index - b.index).map(d => d.embedding);
    }

    /** Provider call through the response cache: a hit never reaches the provider (nor needs a key). @private */
    async _cached(ctx, request, cacheControl, call) {
        const entry = await this._cacheLookup(ctx, request, cacheControl);
        if (entry?.response) return ResponseCacheService.asResponse(entry.response, ctx.startedAt);
        const response = await call();
        if (entry) this._responseCache.store(entry, response); // never throws; off the response path
        return response;
    }

    /**
     * Which model actually answered, for the caller's `served` object (X-Gateway-Model /
     * X-Gateway-Provider response headers): differs from the one asked for after a
     * virtual model's routing, a fallback or a `downgrade` limit. @private
     */
    _reportServed(ctx, served) {
        if (!served) return;
        served.model = ctx.model;
        served.provider = ctx.adapterId;
        served.requestedModel = ctx.virtualModel ?? ctx.requestedModel;
        served.fallbackFrom = ctx.fallbackFrom ?? null;
        served.downgradedFrom = ctx.downgradedFrom ?? null;
    }

    /** Optional GatewayEventBus (gateway.llm.fallback events). */
    setEventBus(eventBus) {
        this._eventBus = eventBus;
        return this;
    }

    /** Replaces the retry/timeout policy (AiGatewayBuilder, from the `routing` config block). */
    /** Provider-side RPM/TPM per LLM, model and key (ProviderLimiter), checked before each attempt. */
    setProviderLimiter(limiter) {
        this._providerLimiter = limiter;
        this._llmProvider?.setRateLimitBypass?.(limiter ? (adapterId, model) => limiter.covers(adapterId, model) : null);
        return this;
    }

    /** How much each Tenant may use of each LLM (TenantLlmLimiter), checked per candidate. */
    setTenantLlmLimiter(limiter) {
        this._tenantLlmLimiter = limiter;
        return this;
    }

    /** @private */
    _refundTenantLlm(ctx) {
        const reservation = ctx.tenantLlmReservation;
        if (!reservation) return;
        ctx.tenantLlmReservation = null;
        this._tenantLlmLimiter?.refund(reservation).catch(() => { });
    }

    /** @private */
    _reconcileTenantLlm(ctx) {
        const reservation = ctx.tenantLlmReservation;
        if (!reservation) return;
        ctx.tenantLlmReservation = null;
        this._tenantLlmLimiter?.reconcile(reservation, ctx.providerResponse?.usage ?? ctx.response?.usage).catch(() => { });
    }

    setRetryPolicy(policy) {
        this._retryPolicy = policy;
        return this;
    }

    /**
     * LlmProvider.send with the call's timeout and retries. Each attempt goes through
     * LlmProvider again (circuit breaker, provider rate limit). @private
     */
    async _send(ctx, request, key) {
        const { retry, timeoutMs } = this._retryPolicy.resolve(request.llm?.id, request.llm?.model);
        for (let attempt = 0; ; attempt++) {
            try {
                ctx.keyRef = key.keyRef;
                const reservation = await this._providerLimiter?.take(request, key.keyRef);
                const response = await this._llmProvider.send(request, key.apiKey, { timeoutMs, keyRef: key.keyRef, ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}) });
                this._providerLimiter?.reconcile(reservation, response?.usage);
                return response;
            } catch (err) {
                this._reportKey(key, err);
                const delay = this._retryPolicy.delayMs(err, attempt, retry);
                if (delay === null) throw err;
                this._onRetry(ctx, err, attempt, delay);
                await this._sleep(delay);
                key = await this._resolveKey(ctx, request); // another key, if the LLM has several
            }
        }
    }

    /** Structured output validation with retry (StructuredOutputValidator), or null. Non-streamed calls only. */
    setStructuredOutputs(validator) {
        this._structuredOutputs = validator;
        return this;
    }

    /**
     * _send() + structured output validation: a reply that doesn't match the request's
     * `responseFormat` is sent back to the model with the validation errors, up to
     * `retries` times (same candidate and key). The returned usage adds up every
     * attempt, so cost, quotas and the usage record count what was really spent.
     * @private
     */
    async _sendChecked(ctx, request, key) {
        const validator = this._structuredOutputs;
        if (!validator || !validator.applies(request)) return this._notTruncated(request, await this._send(ctx, request, key));
        let usage = null;
        for (let attempt = 0; ; attempt++) {
            const response = this._notTruncated(request, await this._send(ctx, request, key));
            usage = addUsage(usage, response.usage);
            const { valid, errors, message } = validator.check(request.responseFormat, response);
            ctx.structuredOutput = { valid, retries: attempt };
            if (valid) return { ...response, ...(message !== undefined ? { message } : {}), usage };
            try { this._telemetry?.recordMetric('llm.structured_output_invalid', 1, { provider: ctx.adapterId, model: ctx.model, route: ctx.route }); } catch { /* never breaks the call */ }
            if (attempt >= validator.retries) {
                log.warn(`structured output still invalid after ${attempt + 1} attempt(s) (${ctx.adapterId}/${ctx.model}): ${errors.join('; ')}`, { correlation: ctx.correlationId });
                if (validator.onFailure === 'return') return { ...response, usage };
                throw new GatewayError(502, 'STRUCTURED_OUTPUT_INVALID',
                    `the model's reply does not match the requested response_format after ${attempt + 1} attempt(s): ${errors.join('; ')}`,
                    { details: { errors, attempts: attempt + 1 } });
            }
            request = {
                ...request,
                messages: [
                    ...request.messages,
                    { role: 'assistant', content: response.message ?? '' },
                    { role: 'user', content: validator.feedback(request.responseFormat, errors) },
                ],
            };
        }
    }

    /**
     * The cost a provider reports for one of its sessions (ElevenLabs conversations), read with the
     * key the gateway resolves for the user who made the calls. 501 when the adapter can't tell.
     */
    async providerSessionCost({ adapterId, username, providerSessionId }) {
        const adapter = this._llmProvider.adapters?.get?.(adapterId);
        if (typeof adapter?.conversationCost !== 'function') throw new GatewayError(501, 'PROVIDER_COST_UNSUPPORTED', `LLM "${adapterId}" does not report session costs`);
        const key = await this._resolveKey({ username, residency: null }, { llm: { id: adapterId } });
        return adapter.conversationCost(key.apiKey, providerSessionId);
    }

    /**
     * A structured output the model cut at max_tokens is not the requested JSON (and with Claude's
     * output tool it would come back empty): 502, whether or not validation is on.
     */
    _notTruncated(request, response) {
        if (request?.responseFormat && response?.stopReason === 'max_tokens' && !response.toolCalls?.length) {
            throw new GatewayError(502, 'STRUCTURED_OUTPUT_TRUNCATED',
                'the model reached max_tokens before completing the structured output — raise max_tokens');
        }
        return response;
    }

    /**
     * The API key of this attempt: { apiKey, keyRef, keyId }. Repositories with several
     * keys per LLM (getApiKeyEntry) pick one, skipping keys cooling down. @private
     */
    async _resolveKey(ctx, request) {
        const regions = ctx.residency ?? null;
        if (regions) {
            // Data residency: checked here too, so a model switched by a later stage
            // (FinOps downgrade) can't skip the ResidencyStage check.
            const declared = this._llmProvider.modelRegions?.(request.llm?.id, request.llm?.model) ?? null;
            if (!modelAllowed(declared, regions)) throw residencyUnsatisfiable(`model "${request.llm?.model}" is not served in an allowed region (${regions.join(', ')})`, { model: request.llm?.model, regions });
        }
        let key;
        if (typeof this._apiKeyRepository.getApiKeyEntry === 'function') {
            key = await this._apiKeyRepository.getApiKeyEntry(ctx.username, request.llm?.id, regions ? { regions } : undefined);
        } else {
            if (regions) throw residencyUnsatisfiable(`the API key store can't tell the region of the keys of "${request.llm?.id}"`, { adapterId: request.llm?.id, regions });
            key = { apiKey: await this._apiKeyRepository.getApiKey(ctx.username, request.llm?.id), keyRef: null, keyId: null };
        }
        ctx.region = key?.region ?? null;
        return key;
    }

    _reportKey(key, err) {
        try { this._apiKeyRepository.reportKeyResult?.(key?.keyRef, err); } catch { /* never breaks the call */ }
    }

    /**
     * LlmProvider.stream started with retries — only while no event has been produced;
     * once text flows, a failure ends the stream. @returns {{ events, first }} @private
     */
    async _startStream(ctx, request, key) {
        const { retry, timeoutMs, streamIdleTimeoutMs } = this._retryPolicy.resolve(request.llm?.id, request.llm?.model);
        for (let attempt = 0; ; attempt++) {
            ctx.keyRef = key.keyRef;
            ctx.providerReservation = await this._providerLimiter?.take(request, key.keyRef) ?? null;
            const events = this._llmProvider.stream(request, key.apiKey, { timeoutMs, idleTimeoutMs: streamIdleTimeoutMs, keyRef: key.keyRef, signal: ctx.abort?.signal ?? null, ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}) });
            try {
                const first = await events.next(); // provider errors surface here, before any event
                return { events, first };
            } catch (err) {
                this._reportKey(key, err);
                const delay = this._retryPolicy.delayMs(err, attempt, retry);
                if (delay === null) throw err;
                this._onRetry(ctx, err, attempt, delay);
                await this._sleep(delay);
                key = await this._resolveKey(ctx, request);
            }
        }
    }

    _onRetry(ctx, err, attempt, delay) {
        ctx.attempts = attempt + 2;
        log.warn(`retrying ${ctx.adapterId}/${ctx.model} in ${delay}ms after ${err.code ?? err.httpStatus} (attempt ${attempt + 2})`, { correlation: ctx.correlationId });
        try {
            this._telemetry?.recordMetric('llm.retries', 1, { provider: ctx.adapterId, model: ctx.model, route: ctx.route, error_code: String(err.code ?? 'Error') });
        } catch { /* never breaks the call */ }
    }

    /**
     * Attribution tags a caller may set (UsageTags: `session`, `internal`).
     * @param {{ internalRoles?: string[] }} opts - roles allowed to mark a call internal
     */
    setUsageTags({ internalRoles = [] } = {}) {
        this._internalRoles = Array.isArray(internalRoles) ? internalRoles : [];
        return this;
    }

    /** Appends a stage (runs after the ones already registered). */
    addStage(stage) {
        if (!stage || typeof stage.name !== 'string') throw new Error('[LlmCallPipeline] a stage needs a name');
        this._stages.push(stage);
        return this;
    }

    /** @returns {string[]} Registered stage names, in order. */
    get stageNames() {
        return this._stages.map(s => s.name);
    }

    /**
     * Non-streaming call.
     *
     * @param {object} request
     * @param {object} [metadata={}]
     * @param {object} [opts]
     * @param {string} [opts.route='llm.call']
     * @param {string|null} [opts.taskId]       - Scopes the Secure Data vault; recorded on the span.
     * @param {string|null} [opts.rootTaskId]   - Top task of a delegation tree (task budgets); defaults to taskId.
     * @param {string|null} [opts.agentName]
     * @param {object|null} [opts.parentSpan]   - e.g. the task's root span.
     * @param {Function} [opts.transformResponse] - (response) => void, runs on the restored
     *   response before it is recorded (Orchestrator.send uses it to flag input_required).
     * @returns {Promise<{ response, redactedRequest, redactedResponse, protectedRequest, providerResponse, context }>}
     */
    async execute(request, metadata = {}, { route = 'llm.call', taskId = null, rootTaskId = null, agentName = null, parentSpan = null, transformResponse = null, cache = null, served = null } = {}) {
        const ctx = this._context(request, metadata, { route, taskId, rootTaskId, agentName, stream: false });
        const span = this._startSpan(ctx, parentSpan);

        try {
            await this._runBefore(ctx);
            // A stage may have changed the request (e.g. a `downgrade` limit switched the model).
            const req = ctx.request;

            if (this._secureDataGuard) {
                const guarded = await this._secureDataGuard.protect(req, { taskId: ctx.vaultScope ?? taskId, metadata });
                const sent = await this._guardRequest(ctx, guarded.request);
                ctx.protectedRequest = sent;
                ctx.redactedRequest = guarded.redactedRequest;
                const answered = await this._cached(ctx, sent, cache, () => this._withCandidates(ctx, sent, (r, key) => this._sendChecked(ctx, r, key)));
                ctx.providerResponse = await this._guardResponse(ctx, answered);
                const restored = await this._secureDataGuard.restore(ctx.providerResponse, guarded.session);
                ctx.response = restored.response;
                ctx.redactedResponse = restored.redactedResponse;
            } else {
                const sent = await this._guardRequest(ctx, req);
                ctx.protectedRequest = ctx.redactedRequest = sent;
                const answered = await this._cached(ctx, sent, cache, () => this._withCandidates(ctx, sent, (r, key) => this._sendChecked(ctx, r, key)));
                ctx.providerResponse = ctx.response = ctx.redactedResponse = await this._guardResponse(ctx, answered);
            }

            if (transformResponse) transformResponse(ctx.response);
            this._reportServed(ctx, served);
            await this._runAfter(ctx);
            this._finish(ctx, span, 'ok');

            return {
                response: ctx.response,
                redactedRequest: ctx.redactedRequest,
                redactedResponse: ctx.redactedResponse,
                protectedRequest: ctx.protectedRequest,
                providerResponse: ctx.providerResponse,
                context: ctx,
            };
        } catch (err) {
            this._fail(ctx, span, err);
            throw err;
        }
    }

    /**
     * Streaming call. Everything that can reject the call — a stage, a BLOCK
     * rule, a missing API key, an open circuit, the rate limit, the provider's
     * first error — throws here, before the first event, so transports can
     * still answer with a plain HTTP error.
     *
     * @param {object} request
     * @param {object} [metadata={}]
     * @param {object} [opts] - { route = 'llm.stream', taskId, agentName, parentSpan }
     * @returns {Promise<AsyncGenerator<{ type: 'text', text: string } | { type: 'tool_call_delta', index: number, id?: string, name?: string, arguments: string } | { type: 'done', response: object }>>}
     */
    /**
     * Embeddings (POST /v1/embeddings). Same stages (rate limits, budgets, cost,
     * usage record), retries, timeouts and API key resolution as a chat call.
     * Secure Data protects the input texts (no restore: vectors come back). For
     * the stages the call looks like a chat call: `messages` = one user message per
     * input text (estimates, Secure Data), `llm.maxTokens: 1` (no output tokens).
     *
     * @param {{ llm: { id, model }, input: string[], dimensions?, encodingFormat? }} request
     * @returns {Promise<{ response: { data, usage, latency }, context }>}
     */
    async embed(request, metadata = {}, { route = 'openai.embeddings' } = {}) {
        return this._nonChat(request, metadata, {
            route,
            texts: request.input,
            rebuild: (req, texts) => ({ ...req, input: texts }),
            invoke: (r, apiKey, opts) => this._llmProvider.embed(r, apiKey, opts),
        });
    }

    /**
     * Image generation (POST /v1/images/generations): same stages, retries, timeouts
     * and key resolution; Secure Data protects the prompt (nothing to restore in an image).
     *
     * @param {{ llm: { id, model }, prompt: string, n?, size?, quality?, style?, responseFormat? }} request
     * @returns {Promise<{ response: { data, usage, latency }, context }>}
     */
    async generateImage(request, metadata = {}, { route = 'openai.images' } = {}) {
        return this._nonChat(request, metadata, {
            route,
            texts: [request.prompt],
            rebuild: (req, [prompt]) => ({ ...req, prompt }),
            invoke: (r, apiKey, opts) => this._llmProvider.generateImage(r, apiKey, opts),
        });
    }

    /**
     * Text-to-speech (POST /v1/audio/speech): rate limits, budgets, Secure Data and guardrails on
     * the text (and the voice instructions), per-user/Tenant key, retries, cost per character.
     * @param {{ llm: { id, model }, input: string, voice?, responseFormat?, speed?, instructions? }} request
     */
    async speak(request, metadata = {}, { route = 'openai.audio.speech' } = {}) {
        const texts = request.instructions ? [request.input, request.instructions] : [request.input];
        return this._nonChat(request, metadata, {
            route,
            texts,
            rebuild: (req, [input, instructions]) => ({ ...req, input, ...(request.instructions ? { instructions } : {}) }),
            invoke: (r, apiKey, opts) => this._llmProvider.speak(r, apiKey, opts),
        });
    }

    /**
     * Realtime voice session (transports.realtime). The opening goes through the stages like a
     * call — model access, credential scopes, rate limits, budgets/quotas, residency — with the
     * session `instructions` as its text: Secure Data BLOCK rules and input guardrails can refuse
     * it (nothing is substituted: the model speaks, and audio can't be restored), and only the
     * protected version is ever recorded. Then the caller's key, the provider limit and
     * LlmProvider.openRealtime (breaker, timeout).
     *
     * Every response of the session is a turn: `turn(usage)` runs the stages again (limits are
     * checked per turn — a turn over budget throws, and the caller closes the session) and records
     * a usage record with its cost (route `realtime.turn`).
     *
     * @param {{ llm: { id, model }, realtime: object }} request - realtime = start options (instructions, voice, tools…)
     * @returns {Promise<{ session, context, turn: (usage) => Promise<object> }>}
     */
    /**
     * Instructions sent in the middle of a realtime session (session.update): Secure Data BLOCK rules
     * and input guardrails, like the opening ones. Throws on a violation; nothing is recorded.
     */
    async checkRealtimeInstructions(instructions, metadata = {}, { sessionId = null } = {}) {
        const ctx = this._context({ llm: {}, messages: [{ role: 'user', content: String(instructions) }] }, metadata, { route: 'realtime.update', stream: true });
        ctx.sessionId = sessionId;
        if (this._secureDataGuard) {
            const guarded = await this._secureDataGuard.protect(ctx.request, { metadata }); // BLOCK → throws
            await this._guardRequest(ctx, guarded.request);
        } else {
            await this._guardRequest(ctx, ctx.request);
        }
    }

    async openRealtime(request, metadata = {}, { route = 'realtime.session', timeoutMs = 15000, sessionId = null } = {}) {
        const instructions = String(request.realtime?.instructions ?? '');
        const asChat = (r) => ({ ...r, llm: { ...r.llm, maxTokens: 1 }, messages: instructions ? [{ role: 'user', content: instructions }] : [] });
        const ctx = this._context(asChat(request), metadata, { route, stream: true });
        ctx.sessionId = sessionId;
        const span = this._startSpan(ctx, null);
        let session;
        try {
            await this._runBefore(ctx);
            const req = { ...request, llm: { ...request.llm, id: ctx.request.llm.id, model: ctx.request.llm.model } };
            if (this._secureDataGuard && instructions) {
                const guarded = await this._secureDataGuard.protect(ctx.request, { metadata }); // BLOCK → throws
                await this._guardRequest(ctx, guarded.request);
                ctx.redactedRequest = ctx.protectedRequest = guarded.redactedRequest ?? guarded.request;
            } else {
                ctx.redactedRequest = ctx.protectedRequest = await this._guardRequest(ctx, ctx.request);
            }
            const key = await this._resolveKey(ctx, req);
            ctx.keyRef = key.keyRef;
            ctx.tenantLlmReservation = await this._tenantLlmLimiter?.take(ctx, req) ?? null;
            await this._providerLimiter?.take(req, key.keyRef);
            session = await this._llmProvider.openRealtime(req, key.apiKey, { timeoutMs, keyRef: key.keyRef, ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}) });
            ctx.response = { message: null, toolCalls: [], stopReason: 'session_open', usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 } };
            ctx.providerResponse = ctx.redactedResponse = ctx.response;
            await this._runAfter(ctx);
            this._finish(ctx, span, 'ok');
        } catch (err) {
            this._fail(ctx, span, err);
            try { session?.close(); } catch { /* ignore */ }
            throw err;
        }
        const pipeline = this;
        const turn = async (usage) => {
            const t = pipeline._context(asChat({ ...request, llm: { ...request.llm, id: ctx.request.llm.id, model: ctx.request.llm.model } }), metadata, { route: 'realtime.turn', stream: true });
            t.sessionId = sessionId;
            t.keyRef = ctx.keyRef;
            const turnSpan = pipeline._startSpan(t, null);
            try {
                await pipeline._runBefore(t);
                t.redactedRequest = t.protectedRequest = ctx.redactedRequest;
                t.response = t.providerResponse = t.redactedResponse = { message: null, toolCalls: [], stopReason: 'end_turn', usage };
                await pipeline._runAfter(t);
                pipeline._finish(t, turnSpan, 'ok');
                return t;
            } catch (err) {
                pipeline._fail(t, turnSpan, err);
                throw err;
            }
        };
        return { session, context: ctx, turn };
    }

    /**
     * Calls whose input is text and whose output is not (embeddings, images). For the
     * stages the call looks like a chat call — `messages` = one user message per input
     * text (estimates, Secure Data), `llm.maxTokens: 1` — and Secure Data protects
     * those texts (no restore). @private
     */
    async _nonChat(request, metadata, { route, texts, rebuild, invoke }) {
        const asChat = { ...request, llm: { ...request.llm, maxTokens: 1 }, messages: texts.map(text => ({ role: 'user', content: text })) };
        const ctx = this._context(asChat, metadata, { route, stream: false });
        const span = this._startSpan(ctx, null);
        try {
            await this._runBefore(ctx);
            let req = ctx.request;
            if (this._secureDataGuard) {
                const guarded = await this._secureDataGuard.protect(req, { metadata });
                const sent = await this._guardRequest(ctx, guarded.request);
                req = rebuild(sent, sent.messages.map(m => (typeof m.content === 'string' ? m.content : '')));
                ctx.redactedRequest = guarded.redactedRequest;
            } else {
                const sent = await this._guardRequest(ctx, req);
                req = rebuild(sent, sent.messages.map(m => (typeof m.content === 'string' ? m.content : '')));
                ctx.redactedRequest = req;
            }
            ctx.protectedRequest = req;
            const once = async (r, key) => {
                const { retry, timeoutMs } = this._retryPolicy.resolve(r.llm?.id, r.llm?.model);
                for (let attempt = 0; ; attempt++) {
                    try {
                        ctx.keyRef = key.keyRef;
                        const reservation = await this._providerLimiter?.take(r, key.keyRef);
                        const result = await invoke(r, key.apiKey, { timeoutMs, keyRef: key.keyRef, ...(key.baseUrl ? { baseUrl: key.baseUrl } : {}) });
                        this._providerLimiter?.reconcile(reservation, result?.usage);
                        return result;
                    } catch (err) {
                        this._reportKey(key, err);
                        const delay = this._retryPolicy.delayMs(err, attempt, retry);
                        if (delay === null) throw err;
                        this._onRetry(ctx, err, attempt, delay);
                        await this._sleep(delay);
                        key = await this._resolveKey(ctx, r);
                    }
                }
            };
            ctx.providerResponse = ctx.response = ctx.redactedResponse = await this._withCandidates(ctx, req, once);
            await this._runAfter(ctx);
            this._finish(ctx, span, 'ok');
            return { response: ctx.response, context: ctx };
        } catch (err) {
            this._fail(ctx, span, err);
            throw err;
        }
    }

    async stream(request, metadata = {}, { route = 'llm.stream', taskId = null, agentName = null, parentSpan = null, cache = null, served = null } = {}) {
        const ctx = this._context(request, metadata, { route, taskId, agentName, stream: true });
        ctx.abort = new AbortController(); // aborted when the consumer leaves
        const span = this._startSpan(ctx, parentSpan);

        let events;
        let first;
        let restorer;
        let cacheEntry = null;
        try {
            await this._runBefore(ctx);
            const req = ctx.request;
            const guarded = this._secureDataGuard
                ? await this._secureDataGuard.protect(req, { taskId: ctx.vaultScope ?? taskId, metadata })
                : { request: req, redactedRequest: req, session: null };
            const sent = await this._guardRequest(ctx, guarded.request);
            ctx.protectedRequest = sent;
            ctx.redactedRequest = guarded.redactedRequest ?? guarded.request;
            cacheEntry = await this._cacheLookup(ctx, sent, cache);
            if (cacheEntry?.response) {
                // A hit is replayed as a stream: the whole text, then done.
                const cached = ResponseCacheService.asResponse(cacheEntry.response, ctx.startedAt);
                events = (async function* () {
                    if (cached.message) yield { type: 'text', text: cached.message };
                    yield { type: 'done', response: cached };
                })();
                first = await events.next();
            } else if (this._structuredOutputs?.applies(sent)) {
                // Structured output validation needs the whole reply (and maybe another attempt)
                // before anything is sent: the checked reply is then replayed as a stream.
                const checked = await this._withCandidates(ctx, sent, (r, key) => this._sendChecked(ctx, r, key));
                events = (async function* () {
                    if (checked.message) yield { type: 'text', text: checked.message };
                    yield { type: 'done', response: checked };
                })();
                first = await events.next();
            } else {
                ({ events, first } = await this._withCandidates(ctx, sent, (r, apiKey) => this._startStream(ctx, r, apiKey)));
            }
            // Output guardrails that may block or redact can't act on text already sent: the
            // reply is read whole and checked first, then replayed (no token-by-token streaming).
            if (this._contentGuard && await this._contentGuard.buffersOutput(ctx)) {
                let done = null;
                for (let step = first; !step.done; step = await events.next()) {
                    if (step.value?.type === 'done') done = step.value.response;
                }
                if (!done) throw new Error('[LlmCallPipeline] stream ended without a response');
                if (cacheEntry && !cacheEntry.response) this._responseCache.store(cacheEntry, done);
                cacheEntry = null; // stored (or a hit) already
                const checked = await this._guardResponse(ctx, done);
                events = (async function* () {
                    if (checked.message) yield { type: 'text', text: checked.message };
                    yield { type: 'done', response: checked, guarded: true };
                })();
                first = await events.next();
            }
            restorer = this._secureDataGuard?.streamRestorer(guarded.session) ?? null;
            // The model can't change once the stream started (no fallback after the first event).
            this._reportServed(ctx, served);
        } catch (err) {
            this._fail(ctx, span, err);
            throw err;
        }

        const pipeline = this;
        let started = false;
        const output = (async function* () {
            let finished = false;
            started = true;
            try {
                for (let step = first; !step.done; step = await events.next()) {
                    const event = step.value;
                    if (event.type === 'text') {
                        const text = restorer ? await restorer.push(event.text) : event.text;
                        if (text) {
                            if (ctx.firstTokenAt === null) ctx.firstTokenAt = Date.now();
                            yield { type: 'text', text };
                        }
                        continue;
                    }
                    if (event.type === 'tool_call_delta') {
                        // With Secure Data the arguments carry substitutes: they go out
                        // restored, whole, with `done`.
                        if (restorer && !restorer.passesToolDeltas()) continue;
                        if (ctx.firstTokenAt === null) ctx.firstTokenAt = Date.now();
                        yield event;
                        continue;
                    }
                    if (event.type !== 'done') { yield event; continue; }

                    if (cacheEntry && !cacheEntry.response) pipeline._responseCache.store(cacheEntry, event.response);
                    // Flag-only output rules (buffered streams were already checked).
                    if (!event.guarded) event.response = await pipeline._guardResponse(ctx, event.response);
                    ctx.providerResponse = event.response;
                    let response = event.response;
                    if (restorer) {
                        const restored = await restorer.finish(event.response);
                        if (restored.text) {
                            if (ctx.firstTokenAt === null) ctx.firstTokenAt = Date.now();
                            yield { type: 'text', text: restored.text };
                        }
                        response = restored.response;
                        ctx.redactedResponse = restored.redactedResponse ?? null;
                    } else {
                        ctx.redactedResponse = response;
                    }
                    ctx.response = response;
                    pipeline._providerLimiter?.reconcile(ctx.providerReservation, event.response?.usage);
                    await pipeline._runAfter(ctx);
                    finished = true;
                    pipeline._finish(ctx, span, 'ok');
                    yield { type: 'done', response };
                }
            } catch (err) {
                if (ctx.abort.signal.aborted) return; // the consumer left while the provider was silent
                finished = true;
                pipeline._fail(ctx, span, err);
                throw err;
            } finally {
                // The consumer stopped iterating (client disconnected) before `done`.
                if (!finished) {
                    ctx.abort.abort();
                    pipeline._abort(ctx, span);
                }
            }
        })();
        // return() on a generator waits for the pending next() and does nothing before the first one:
        // a consumer that leaves cancels the provider call at once, whatever the generator was doing.
        const finish = output.return.bind(output);
        output.return = (value) => {
            ctx.abort.abort();
            if (!started) { started = true; pipeline._abort(ctx, span); }
            return finish(value);
        };
        return output;
    }

    // ─── Internals ───────────────────────────────────────────────────────────

    _context(request, metadata, { route, taskId, rootTaskId = null, agentName, stream }) {
        const tags = UsageTags.apply(request, metadata, { internalRoles: this._internalRoles ?? [] });
        const ctx = new CallContext({
            request: tags.request, metadata, route, stream, taskId, rootTaskId, agentName,
            correlationId: RequestContext.correlationId(),
        });
        ctx.sessionId = tags.sessionId;
        ctx.parentSessionId = tags.parentSessionId;
        ctx.internal = tags.internal;
        return ctx;
    }

    async _runBefore(ctx) {
        for (const stage of this._stages) {
            if (typeof stage.before === 'function') await stage.before(ctx);
        }
    }

    async _runAfter(ctx) {
        for (const stage of this._stages) {
            if (typeof stage.after === 'function') await stage.after(ctx);
        }
    }

    async _runOnError(ctx, err) {
        for (const stage of this._stages) {
            if (typeof stage.onError !== 'function') continue;
            try {
                await stage.onError(ctx, err);
            } catch (stageErr) {
                log.warn(`stage "${stage.name}" onError failed: ${stageErr.message}`, { err: stageErr });
            }
        }
    }

    _captureContent(ctx) {
        return this._captureContentRoutes.has(ctx.route);
    }

    _startSpan(ctx, parentSpan) {
        if (!this._telemetry) return null;
        const attributes = {
            'gen_ai.system': ctx.adapterId,
            'gen_ai.request.model': ctx.model,
            'gateway.route': ctx.route,
            'gateway.stream': ctx.stream,
        };
        if (ctx.taskId) attributes['task.id'] = ctx.taskId;
        if (ctx.correlationId) attributes['gateway.correlation_id'] = ctx.correlationId;
        const span = this._telemetry.startSpan('llm.call', attributes, parentSpan);
        // Without Secure Data the prompt is recorded up front (as it always was); with it, only
        // after protect() — the protected form, never the raw messages.
        if (!this._secureDataGuard && this._captureContent(ctx)) {
            span?.setAttribute('gen_ai.prompt', truncate(ctx.request.messages));
        }
        // trace_id for this request's log lines (PinoLogger), when not set yet.
        if (span && !RequestContext.get()?.traceId) {
            const traceId = this._telemetry.getTraceParent?.(span)?.split('-')[1];
            if (traceId) RequestContext.set('traceId', traceId);
        }
        return span;
    }

    _finish(ctx, span, status) {
        ctx.endedAt = Date.now();
        this._reconcileTenantLlm(ctx);
        ctx.status = status;
        const response = ctx.response ?? {};
        const usage = response.usage ?? {};
        if (span) {
            try {
                if (this._secureDataGuard && this._captureContent(ctx) && ctx.redactedRequest) {
                    span.setAttribute('gen_ai.prompt', truncate(ctx.redactedRequest.messages));
                }
                span.setAttribute('gen_ai.usage.input_tokens', usage.inputTokens ?? 0);
                span.setAttribute('gen_ai.usage.output_tokens', usage.outputTokens ?? 0);
                span.setAttribute('gen_ai.usage.cache_write_tokens', usage.cacheWriteTokens ?? 0);
                span.setAttribute('gen_ai.usage.cache_read_tokens', usage.cacheReadTokens ?? 0);
                span.setAttribute('gen_ai.response.stop_reason', response.stopReason);
                if (ctx.ttftMs !== null) span.setAttribute('gen_ai.response.time_to_first_token_ms', ctx.ttftMs);
                if (Number.isSafeInteger(ctx.costNanoUsd)) {
                    span.setAttribute('gateway.cost_nano_usd', ctx.costNanoUsd);
                    span.setAttribute('gateway.cost_micro_usd', ctx.costMicroUsd);
                }
                if (ctx.attempts > 1) span.setAttribute('gateway.attempts', ctx.attempts);
                if (ctx.structuredOutput?.retries) span.setAttribute('gateway.structured_output.retries', ctx.structuredOutput.retries);
                if (ctx.structuredOutput && !ctx.structuredOutput.valid) span.setAttribute('gateway.structured_output.valid', false);
                if (ctx.virtualModel) {
                    span.setAttribute('gateway.virtual_model', ctx.virtualModel);
                    span.setAttribute('gen_ai.response.model', ctx.model);
                }
                if (ctx.fallbackFrom) span.setAttribute('gateway.fallback_from', ctx.fallbackFrom);
                if (ctx.cache) span.setAttribute('gateway.cache', ctx.cache);
                if (ctx.prompt) span.setAttribute('gateway.prompt', `${ctx.prompt.name}@${ctx.prompt.version}`);
                if (ctx.experiment) span.setAttribute('gateway.experiment', `${ctx.experiment.name}:${ctx.experiment.variant}`);
                if (ctx.region) span.setAttribute('gateway.region', ctx.region);
                if (ctx.guardrails?.actions.length) span.setAttribute('gateway.guardrails', ctx.guardrails.actions.map(a => `${a.direction}:${a.action}:${a.categories.join('+')}`).join(','));
                if (ctx.cacheScore !== null && ctx.cacheScore !== undefined) span.setAttribute('gateway.cache.score', ctx.cacheScore);
                if (ctx.keyRef) span.setAttribute('gateway.key_ref', ctx.keyRef);
                if (ctx.downgradedFrom) {
                    span.setAttribute('gateway.downgraded_from', ctx.downgradedFrom);
                    span.setAttribute('gen_ai.response.model', ctx.model);
                }
                if (this._captureContent(ctx)) {
                    const completion = ctx.redactedResponse ?? response;
                    span.setAttribute('gen_ai.completion', truncate(completion.message ?? completion.toolCalls));
                }
                span.setStatus('OK');
                span.end();
            } catch (err) {
                log.warn(`could not record the llm.call span: ${err.message}`);
            }
        }
        this._recordMetrics(ctx, usage, response.latency ?? ctx.durationMs);
    }

    _fail(ctx, span, err) {
        ctx.endedAt = Date.now();
        this._refundTenantLlm(ctx);
        // rejected = refused for a client-side reason (4xx: quota, BLOCK rule, rate limit,
        // bad request…); error = failure (5xx, network, unexpected).
        const status = httpStatusOf(err);
        ctx.status = status !== null && status < 500 ? 'rejected' : 'error';
        ctx.error = err;
        this._recordOutcome(ctx, err);
        this._runOnError(ctx, err).catch(() => { });
        if (!span) return;
        try {
            span.setAttribute('error.type', err?.code ?? err?.name ?? 'Error');
            const status = httpStatusOf(err);
            if (status !== null) span.setAttribute('http.response.status_code', status);
            span.recordException(err);
            span.setStatus('ERROR');
            span.end();
        } catch { /* telemetry never breaks the call */ }
    }

    _abort(ctx, span) {
        ctx.endedAt = Date.now();
        this._refundTenantLlm(ctx);
        ctx.status = 'aborted';
        this._recordOutcome(ctx, null);
        this._runOnError(ctx, Object.assign(new Error('stream aborted by the consumer'), { code: 'STREAM_ABORTED' })).catch(() => { });
        if (!span) return;
        try {
            span.setAttribute('gateway.aborted', true);
            if (ctx.ttftMs !== null) span.setAttribute('gen_ai.response.time_to_first_token_ms', ctx.ttftMs);
            span.setStatus('OK');
            span.end();
        } catch { /* telemetry never breaks the call */ }
    }

    _baseAttrs(ctx) {
        // agentName kept for continuity with the metrics Orchestrator.send emitted before.
        return { model: ctx.model, agentName: ctx.agentName ?? undefined, provider: ctx.adapterId, route: ctx.route };
    }

    /** llm.requests for every outcome, llm.errors for failed/rejected ones. */
    _recordOutcome(ctx, err) {
        const telemetry = this._telemetry;
        if (!telemetry) return;
        try {
            const attrs = this._baseAttrs(ctx);
            telemetry.recordMetric('llm.requests', 1, { ...attrs, status: ctx.status, stream: ctx.stream });
            if (err) telemetry.recordMetric('llm.errors', 1, { ...attrs, status: ctx.status, error_code: String(err.code ?? err.name ?? 'Error') });
        } catch { /* telemetry never breaks the call */ }
    }

    _recordMetrics(ctx, usage, latency) {
        const telemetry = this._telemetry;
        if (!telemetry) return;
        const attrs = this._baseAttrs(ctx);
        this._recordOutcome(ctx, null);
        if (ctx.stream && ctx.ttftMs !== null) {
            telemetry.recordMetric('llm.ttft_ms', ctx.ttftMs, attrs);
            const generationSeconds = (ctx.endedAt - ctx.firstTokenAt) / 1000;
            if (generationSeconds > 0 && usage.outputTokens > 0) {
                telemetry.recordMetric('llm.output_tps', usage.outputTokens / generationSeconds, attrs);
            }
        }
        telemetry.recordMetric('llm.call', 1, attrs);
        telemetry.recordMetric('llm.tokens', usage.inputTokens ?? 0, { ...attrs, type: 'input' });
        telemetry.recordMetric('llm.tokens', usage.outputTokens ?? 0, { ...attrs, type: 'output' });
        telemetry.recordMetric('llm.tokens', usage.cacheWriteTokens ?? 0, { ...attrs, type: 'cache_write' });
        telemetry.recordMetric('llm.tokens', usage.cacheReadTokens ?? 0, { ...attrs, type: 'cache_read' });
        telemetry.recordMetric('llm.latency_ms', latency ?? 0, attrs);
    }
};

/**
 * HTTP status of an error: the gateway's own (`httpStatus`) or the provider
 * SDK's (`status`, e.g. 429/503 from Anthropic/OpenAI). null when unknown.
 */
/** Sum of two normalized usages (structured output retries spend tokens on every attempt). */
function addUsage(total, usage) {
    if (!usage) return total;
    if (!total) return { ...usage };
    const out = { ...total };
    for (const k of ['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'total']) {
        if (usage[k] !== undefined || total[k] !== undefined) out[k] = (total[k] ?? 0) + (usage[k] ?? 0);
    }
    return out;
}

function httpStatusOf(err) {
    const status = err?.httpStatus ?? err?.status ?? err?.statusCode;
    return Number.isInteger(status) ? status : null;
}

/** Same format Orchestrator._truncateForSpan has always used. */
function truncate(value, max = SPAN_TEXT_LIMIT) {
    let str;
    try {
        str = typeof value === 'string' ? value : JSON.stringify(value);
    } catch {
        str = String(value);
    }
    str = DataUriRedactor.redact(str); // attachments' bytes never fill the span
    if (str === undefined) return '';
    return str.length > max ? `${str.slice(0, max)}…[truncated ${str.length - max} chars]` : str;
}
