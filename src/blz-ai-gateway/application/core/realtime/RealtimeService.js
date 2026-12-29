// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const GatewayError = require('../../helper/GatewayError.js');
const log = require('../../helper/Log.js').get('Realtime');

const SAFE_ID = /^[A-Za-z0-9._:@-]{1,128}$/;
const START_FIELDS = ['model', 'voice', 'instructions', 'inputAudioFormat', 'outputAudioFormat', 'audioFormat', 'transcriptionModel',
    'transcriptionLanguage', 'language', 'transcriptionPrompt', 'turnDetection', 'vadThreshold', 'prefixPaddingMs', 'silenceDurationMs',
    'tools', 'toolChoice', 'safetyIdentifier', 'firstMessage', 'channel', 'transcriptionKeywords', 'inputSampleRate', 'outputSampleRate', 'earlyToolCalls'];

/**
 * RealtimeService — realtime voice sessions (replacement of ai-gateway's /ws/realtime-voice):
 * which model a `session.start` gets, the admission of the session through LlmCallPipeline,
 * the accounting of every turn, and the session limits of this replica.
 *
 *   realtime:
 *     defaultModel: gpt-realtime          # when session.start has no model
 *     providers: { openai: OpenAI, azure: AzureOpenAI, elevenlabs: ElevenLabs }   # session.start.provider → LLM
 *     providerModels: { openai: gpt-realtime, azure: AzureOpenAI/realtime, elevenlabs: ElevenLabs/agent }  # provider without model
 *     maxSessions: 200                    # per replica (503 REALTIME_CAPACITY)
 *     maxSessionsPerTenant: 50            # per tenant (or per user without tenants) and replica (429 REALTIME_SESSION_LIMIT)
 *     openTimeoutMs: 15000                # opening the provider session (504)
 *     sessionDefaults:                    # what a session.start that doesn't say gets (ai-gateway's env vars)
 *       voice: alloy
 *       transcriptionModel: whisper-1
 *       transcriptionLanguage: es
 *       transcriptionPrompt: "…"
 *       turnDetection: server_vad          # server_vad | semantic_vad | none
 *       inputAudioFormat: pcm16            # pcm16 | g711_ulaw | g711_alaw
 *       outputAudioFormat: pcm16
 *       inputSampleRate: 24000             # pcm16 only (G.711 is always 8000)
 *       outputSampleRate: 24000
 * `session.started` tells the client the sample rates it must send and will receive
 * (expectedInputSampleRate / expectedOutputSampleRate).
 *
 * Tools run by the gateway: `session.start.mcpTools: ['debts__*', …]` offers those MCP tools to the
 * model (only the ones the caller may call; injected arguments of their tool policy hidden from the
 * schema) and the gateway runs them itself — with the caller's identity, RBAC, tool limits and
 * tool policies (guards, inject, idempotency, UNKNOWN on timeout) — over `session.start.context`
 * (the customer data of the call) — and answers the model; the client still gets
 * `conversation.action` (with `executedBy: 'gateway'`) and then `tool.executed { name, callId,
 * status, durationMs }`. Tools in `session.start.tools` stay the client's (it answers with tool.result).
 *
 * A turn the budget/quota no longer allows ends the session (`error` + close): a call can't keep
 * spending past its limit. The usage of each turn is recorded with its cost (route realtime.turn),
 * `sessionId` included, so /usage/summary?groupBy=sessionId gives the cost per call.
 */
module.exports = class RealtimeService {

    constructor({ pipeline, resolveModel, config = {}, tenantOf = null, telemetry = null, toolCatalog = null, callTool = null, endToolScope = null }) {
        if (!pipeline) throw new Error('[RealtimeService] pipeline is required');
        this._pipeline = pipeline;
        this._resolveModel = resolveModel;
        this._cfg = {
            defaultModel: config.defaultModel ?? 'gpt-realtime',
            providers: Object.fromEntries(Object.entries(config.providers ?? { openai: 'OpenAI', azure: 'AzureOpenAI', elevenlabs: 'ElevenLabs' }).map(([k, v]) => [k.toLowerCase(), v])),
            // session.start with `provider` and no `model`: that provider's realtime model.
            providerModels: Object.fromEntries(Object.entries(config.providerModels ?? { openai: 'gpt-realtime', azure: 'AzureOpenAI/realtime', elevenlabs: 'ElevenLabs/agent' }).map(([k, v]) => [k.toLowerCase(), v])),
            maxSessions: config.maxSessions ?? 200,
            maxSessionsPerTenant: config.maxSessionsPerTenant ?? null,
            openTimeoutMs: config.openTimeoutMs ?? 15000,
            sessionDefaults: RealtimeService.normalizeDefaults(config.sessionDefaults ?? {}),
        };
        this._tenantOf = tenantOf;
        this._toolCatalog = toolCatalog;
        this._callTool = callTool;
        this._endToolScope = endToolScope;
        this._cfg.toolResultTimeoutMs = config.toolResultTimeoutMs ?? 30000;
        this._telemetry = telemetry;
        this._sessions = new Map(); // id → { owner, handle }
        this._draining = false;
        try { telemetry?.observeGauge?.('realtime.sessions', () => [{ value: this._sessions.size, attrs: {} }]); } catch { /* optional */ }
    }

    get activeSessions() { return this._sessions.size; }
    get draining() { return this._draining; }

    /** The model of a session.start: model id (or provider + model as ai-gateway sent them), type realtime. */
    async _target(start, metadata) {
        const model = start.model || (start.provider ? this._cfg.providerModels[String(start.provider).toLowerCase()] : null) || this._cfg.defaultModel;
        const llm = start.provider ? this._cfg.providers[String(start.provider).toLowerCase()] : null;
        if (start.provider && !llm) throw new GatewayError(400, 'REALTIME_PROVIDER_UNKNOWN', `realtime provider "${start.provider}" is not configured (realtime.providers)`);
        for (const candidate of llm ? [model, `${llm}/${model}`] : [model]) {
            const t = await this._resolveModel(candidate, metadata).catch(() => null);
            if (t && t.type === 'realtime' && (!llm || t.adapterId === llm)) return t;
        }
        throw new GatewayError(404, 'model_not_found', `"${model}" is not a realtime model${llm ? ` of ${llm}` : ''}`);
    }

    /**
     * Starts a session.
     * @param {object} start - the session.start event
     * @param {object} metadata - the caller's identity (handshake)
     * @param {{ onEvent: Function, onClose: Function }} sink
     * @returns {Promise<{ sessionId, model, provider, send(event), close(reason) }>}
     */
    async start(start, metadata, { onEvent, onClose }) {
        if (this._draining) throw new GatewayError(503, 'REALTIME_DRAINING', 'this replica is shutting down: open the session again');
        if (this._sessions.size >= this._cfg.maxSessions) throw new GatewayError(503, 'REALTIME_CAPACITY', `this replica has reached ${this._cfg.maxSessions} realtime sessions`);
        const owner = (await Promise.resolve(this._tenantOf?.(metadata?.origin?.username)).catch(() => null)) ?? metadata?.origin?.username ?? '_anonymous';
        if (this._cfg.maxSessionsPerTenant && [...this._sessions.values()].filter(s => s.owner === owner).length >= this._cfg.maxSessionsPerTenant) {
            throw new GatewayError(429, 'REALTIME_SESSION_LIMIT', `at most ${this._cfg.maxSessionsPerTenant} realtime sessions per tenant on this replica`);
        }
        const sessionId = typeof start.sessionId === 'string' && SAFE_ID.test(start.sessionId) ? start.sessionId : crypto.randomUUID();
        const target = await this._target(start, metadata);
        const options = {};
        for (const f of START_FIELDS) if (start[f] !== undefined) options[f] = start[f];
        options.inputAudioFormat = start.inputAudioFormat || start.audioFormat;
        options.outputAudioFormat = start.outputAudioFormat || start.audioFormat;
        options.transcriptionLanguage = start.transcriptionLanguage || start.language;
        delete options.audioFormat; delete options.language; delete options.model;
        for (const [k, v] of Object.entries(this._cfg.sessionDefaults)) if (options[k] === undefined || options[k] === null || options[k] === '') options[k] = v;
        options.toolResultTimeoutMs = this._cfg.toolResultTimeoutMs;

        // MCP tools the gateway runs itself during the call.
        const gatewayTools = new Set();
        if (Array.isArray(start.mcpTools) && start.mcpTools.length) {
            if (!this._toolCatalog || !this._callTool) throw new GatewayError(400, 'REALTIME_TOOLS_UNAVAILABLE', 'this gateway has no MCP tools to run during a call');
            const catalog = await this._toolCatalog(start.mcpTools.map(String), metadata);
            for (const t of catalog) gatewayTools.add(t.name);
            options.tools = [...(Array.isArray(options.tools) ? options.tools : []), ...catalog.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))];
        }
        const toolScope = { id: `realtime:${sessionId}`, context: start.context && typeof start.context === 'object' ? start.context : {} };

        const reservation = { owner, handle: null };
        this._sessions.set(sessionId, reservation); // counted while opening, so concurrent starts can't exceed the limit
        let opened;
        try {
            opened = await this._pipeline.openRealtime({ llm: { id: target.adapterId, model: target.providerModel }, realtime: options }, metadata, { timeoutMs: this._cfg.openTimeoutMs, sessionId });
        } catch (err) {
            this._sessions.delete(sessionId);
            throw err;
        }
        const { session, turn } = opened;
        let closed = false;
        const close = (reason = 'closed') => {
            if (closed) return;
            closed = true;
            this._sessions.delete(sessionId);
            try { session.close(); } catch { /* ignore */ }
            try { this._endToolScope?.(toolScope.id); } catch { /* ignore */ }
            onClose?.({ reason });
        };
        session.on('event', (e) => {
            if (e?.type === 'conversation.action' && gatewayTools.has(e.action?.name)) {
                onEvent?.({ ...e, executedBy: 'gateway' });
                this._runTool(e.action, { ...metadata, toolScope }, session, onEvent, () => closed);
                return;
            }
            onEvent?.(e);
        });
        session.on('usage', ({ usage }) => {
            turn(usage).catch((err) => {
                log.warn(`realtime session ${sessionId} ended by a limit: ${err.code ?? err.message}`);
                onEvent?.({ type: 'error', code: err.code ?? 'REALTIME_TURN_REJECTED', httpStatus: err.httpStatus ?? 500, message: err.message });
                close('limit');
            });
        });
        session.on('close', () => {
            if (closed) return;
            onEvent?.({ type: 'provider.closed', sessionId });
            close('provider_closed');
        });
        const handle = {
            sessionId, model: target.id, provider: target.adapterId,
            inputAudioFormat: options.inputAudioFormat || 'pcm16',
            outputAudioFormat: options.outputAudioFormat || 'pcm16',
            expectedInputSampleRate: RealtimeService.sampleRate(options.inputAudioFormat, options.inputSampleRate),
            expectedOutputSampleRate: RealtimeService.sampleRate(options.outputAudioFormat, options.outputSampleRate),
            send: (event) => {
                if (event?.type !== 'session.update') return session.send(event);
                // New instructions go through the same checks as the opening ones; gateway (MCP) tools
                // can't be swapped mid-call — only the client's own.
                if (event.mcpTools !== undefined) throw new GatewayError(400, 'REALTIME_UPDATE_UNSUPPORTED', 'mcpTools can only be set in session.start');
                const checked = typeof event.instructions === 'string' && event.instructions
                    ? this._pipeline.checkRealtimeInstructions(event.instructions, metadata, { sessionId })
                    : Promise.resolve();
                return checked.then(() => {
                    const tools = Array.isArray(event.tools) ? [...event.tools, ...(options.tools ?? []).filter(t => gatewayTools.has(t.name))] : undefined;
                    return session.send({ ...event, ...(tools ? { tools } : {}) });
                });
            },
            close,
            get bufferedAmount() { return session.bufferedAmount ?? 0; },
        };
        reservation.handle = handle;
        return handle;
    }

    static normalizeDefaults(raw = {}) {
        const allowed = ['voice', 'transcriptionModel', 'transcriptionLanguage', 'transcriptionPrompt', 'turnDetection', 'inputAudioFormat', 'outputAudioFormat', 'inputSampleRate', 'outputSampleRate'];
        const out = {};
        for (const [k, v] of Object.entries(raw ?? {})) {
            if (!allowed.includes(k)) throw new Error(`[realtime.sessionDefaults] unknown field "${k}" (${allowed.join(', ')})`);
            if (v !== undefined && v !== null && v !== '') out[k] = v;
        }
        return out;
    }

    /** Sample rate of an audio format: G.711 is 8 kHz; PCM16 the configured one (24 kHz by default). */
    static sampleRate(format, pcmRate) {
        return /^g711/i.test(String(format ?? '')) ? 8000 : (Number(pcmRate) || 24000);
    }

    /** Runs a gateway tool of the call and answers the model; never throws. @private */
    async _runTool(action, metadata, session, onEvent, isClosed) {
        const started = Date.now();
        let body;
        let isError = false;
        try {
            const result = await this._callTool(action.name, action.arguments && !action.arguments._parseError ? action.arguments : {}, metadata);
            const status = result?._meta?.gateway?.status ?? (result?.isError ? 'FAILED' : 'SUCCESS');
            isError = Boolean(result?.isError);
            body = { status, result: RealtimeService.valueOf(result), ...(result?._meta?.gateway?.message ? { message: result._meta.gateway.message } : {}) };
            if (isError) body.message = 'The action could not be completed. Do NOT tell the customer it was done.';
        } catch (err) {
            isError = true;
            const status = err.details?.status ?? (err.code === 'TOOL_RESULT_UNKNOWN' ? 'UNKNOWN' : (err.httpStatus && err.httpStatus < 500 ? 'REJECTED' : 'FAILED'));
            body = status === 'REJECTED'
                ? { status, reason: err.message, nothingWasDone: true }
                : { status, message: `${status === 'UNKNOWN' ? err.message : 'The action could not be completed.'} Do NOT tell the customer it was done.` };
        }
        if (isClosed()) return;
        try { session.send({ type: 'tool.result', callId: action.callId, result: body, isError }); } catch (err) { log.warn(`tool result of ${action.name} not delivered: ${err.message}`); }
        onEvent?.({ type: 'tool.executed', name: action.name, callId: action.callId, status: body.status, durationMs: Date.now() - started });
    }

    /** Value of an MCP result for the model: structuredContent, else the JSON of its text, else the text. */
    static valueOf(result) {
        if (result?.structuredContent !== undefined) return result.structuredContent;
        const text = Array.isArray(result?.content) ? result.content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : null;
        if (typeof text !== 'string') return result?.content ?? null;
        try { return JSON.parse(text); } catch { return text; }
    }

    /**
     * Stops accepting sessions and waits for the open ones to end (deploys don't cut calls),
     * at most `timeoutMs`; then closes what is left. `notify(handle)` tells each client.
     */
    async drain({ timeoutMs = 60000, notify = null } = {}) {
        this._draining = true;
        for (const s of this._sessions.values()) { try { notify?.(s.handle); } catch { /* ignore */ } }
        const until = Date.now() + timeoutMs;
        while (this._sessions.size && Date.now() < until) await new Promise(r => setTimeout(r, 200));
        for (const s of [...this._sessions.values()]) s.handle?.close('shutdown');
        return this._sessions.size;
    }
};
