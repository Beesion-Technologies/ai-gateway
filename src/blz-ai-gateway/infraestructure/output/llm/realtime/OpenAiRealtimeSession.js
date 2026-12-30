// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { EventEmitter } = require('events');

/**
 * OpenAiRealtimeSession — one live session with the OpenAI Realtime API (GA protocol), shared by
 * OpenAIAdapter and AzureOpenAiAdapter. Implements the gateway's IRealtimeSession port:
 *
 *   send(event)  — canonical client events (the protocol of the realtime transport):
 *     audio.input { audio } · audio.commit · audio.clear · response.create · response.cancel
 *     conversation.item.truncate { itemId, contentIndex, audioEndMs } · assistant.text { text }
 *     tool.result { callId, result (or output), isError?, respond? } — the result of a tool call; the
 *       next response is asked for once every call of the model's last turn was answered and no
 *       response is still being said. A call nobody answers within toolResultTimeoutMs gets an
 *       UNKNOWN result (the model must not claim it was done) and the conversation goes on.
 *       Calls of tools without result (end_conversation) are not waited for.
 *   emits 'event' — canonical server events:
 *     audio.output { audio, responseId, itemId, contentIndex, format, sampleRate } · audio.done
 *     assistant.transcript.delta / .final { text } · user.transcript.delta / .final { text }
 *     text.delta { text } · response.created · response.done { responseId, status, … }
 *     conversation.action { action: { name, callId, itemId, arguments } } · speech.started / .stopped
 *     provider.session.updated · provider.event (anything else) · error { message, details }
 *   emits 'usage' — { responseId, usage } once per response (normalized, for cost and quotas)
 *   emits 'close' — { code, reason }
 *   close()
 *
 * Provider-specific: the session.update built from the start options, and the event mapping.
 */
function audioFormat(format, rate) {
    const f = String(format || 'pcm16').toLowerCase();
    if (['g711_ulaw', 'ulaw', 'pcmu'].includes(f)) return { type: 'audio/pcmu' };
    if (['g711_alaw', 'alaw', 'pcma'].includes(f)) return { type: 'audio/pcma' };
    return { type: 'audio/pcm', rate: rate || 24000 };
}

function turnDetection(o) {
    const t = o.turnDetection ?? 'server_vad';
    if (!t || t === 'none' || t === 'disabled') return null;
    if (t === 'server_vad') return { type: 'server_vad', threshold: o.vadThreshold || 0.5, prefix_padding_ms: o.prefixPaddingMs || 300, silence_duration_ms: o.silenceDurationMs || 500 };
    return { type: t };
}

function toTools(tools = []) {
    return tools.map(t => (t?.type === 'function' && t.name ? t
        : t?.type === 'function' && t.function ? { type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters }
        : { type: 'function', name: t.name, description: t.description, parameters: t.inputSchema ?? t.parameters ?? { type: 'object', properties: {} } }));
}

/** session.update body for the GA Realtime API. */
function sessionConfig(o) {
    const transcription = { model: o.transcriptionModel || 'whisper-1' };
    if (o.transcriptionLanguage) transcription.language = o.transcriptionLanguage;
    if (o.transcriptionPrompt) transcription.prompt = o.transcriptionPrompt;
    const cfg = {
        type: 'realtime',
        model: o.model,
        output_modalities: ['audio'],
        instructions: o.instructions || 'You are a helpful realtime voice assistant. Respond naturally and concisely.',
        audio: {
            input: { format: audioFormat(o.inputAudioFormat, o.inputSampleRate), transcription, turn_detection: turnDetection(o) },
            output: { format: audioFormat(o.outputAudioFormat, o.outputSampleRate), voice: o.voice || 'alloy' },
        },
    };
    if (Array.isArray(o.tools) && o.tools.length) {
        cfg.tools = toTools(o.tools);
        cfg.tool_choice = o.toolChoice || 'auto';
    }
    return cfg;
}

/**
 * Realtime usage → the gateway's usage. Text, audio and image input are priced apart, each fresh
 * or cached (cached text/image → cacheReadTokens, cached audio → audioCacheReadTokens); image tokens
 * used to be lost when the provider reported text_tokens.
 */
function normalizeUsage(u = {}) {
    const inD = u.input_token_details ?? {};
    const outD = u.output_token_details ?? {};
    const cachedD = inD.cached_tokens_details ?? {};
    const cached = inD.cached_tokens ?? 0;
    const audioIn = inD.audio_tokens ?? 0;
    const imageIn = inD.image_tokens ?? 0;
    const textIn = inD.text_tokens ?? Math.max(0, (u.input_tokens ?? 0) - audioIn - imageIn);
    const cachedAudio = Math.min(cachedD.audio_tokens ?? 0, audioIn);
    const cachedImage = Math.min(cachedD.image_tokens ?? 0, imageIn);
    const cachedText = Math.min(cachedD.text_tokens ?? Math.max(0, cached - cachedAudio - cachedImage), textIn);
    const textOut = outD.text_tokens ?? Math.max(0, (u.output_tokens ?? 0) - (outD.audio_tokens ?? 0));
    const audioOut = outD.audio_tokens ?? 0;
    const usage = {
        inputTokens: textIn - cachedText,
        outputTokens: textOut,
        cacheWriteTokens: 0,
        cacheReadTokens: cachedText + cachedImage,
        audioInputTokens: audioIn - cachedAudio,
        audioOutputTokens: audioOut,
        ...(cachedAudio ? { audioCacheReadTokens: cachedAudio } : {}),
        ...(imageIn - cachedImage ? { imageInputTokens: imageIn - cachedImage } : {}),
    };
    usage.total = textIn + audioIn + imageIn + textOut + audioOut;
    return usage;
}

const TOOLS_WITHOUT_RESULT = new Set(['end_conversation']);

/**
 * Instructions of a response that says a fixed text (greeting, farewell). They replace the
 * session's for that response, so the language of the text is given when the caller knows it
 * (`language`, e.g. "Spanish") — only how to pronounce this text, not the language of the call.
 */
function sayExactly(text, language) {
    const name = typeof language === 'string' ? language.replace(/["\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
    const how = name ? `, en ${name} con la pronunciación natural de ese idioma (sin imitar el acento de los nombres propios de otros idiomas)` : '';
    return `Di exactamente este mensaje, sin agregar nada más${how}: "${text}"`;
}

function parseArgs(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return { _parseError: true, _rawArguments: raw }; }
}

class OpenAiRealtimeSession extends EventEmitter {

    /**
     * Opens the provider socket and configures the session.
     * @param {object} p
     * @param {string} p.url
     * @param {object} p.headers
     * @param {object} p.options - start options (model, voice, instructions, formats, VAD, tools…)
     * @param {AbortSignal} [p.signal]
     * @param {Function} [p.WebSocket] - tests
     */
    static async open({ url, headers, options, signal, WebSocket = require('ws') }) {
        if (signal?.aborted) throw Object.assign(new Error('realtime session open timed out'), { name: 'AbortError' });
        const ws = new WebSocket(url, { headers });
        ws.on('error', () => { }); // one that arrives after it was opened, or given up, must not end the process
        await new Promise((resolve, reject) => {
            const onAbort = () => { try { ws.terminate?.(); } catch { /* ignore */ } reject(Object.assign(new Error('realtime session open timed out'), { name: 'AbortError' })); };
            signal?.addEventListener?.('abort', onAbort, { once: true });
            ws.once('open', () => { signal?.removeEventListener?.('abort', onAbort); resolve(); });
            ws.once('unexpected-response', (_req, res) => {
                signal?.removeEventListener?.('abort', onAbort);
                reject(Object.assign(new Error(`realtime provider refused the session: HTTP ${res.statusCode}`), { status: res.statusCode, headers: res.headers }));
            });
            ws.once('error', (err) => { signal?.removeEventListener?.('abort', onAbort); reject(err); });
        });
        const session = new OpenAiRealtimeSession(ws, options);
        session._sendJson({ type: 'session.update', session: sessionConfig(options) });
        return session;
    }

    constructor(ws, options = {}) {
        super();
        this._ws = ws;
        this._options = options;
        this._announced = new Set(); // call ids announced early (earlyToolCalls), until their response.done
        this.model = options.model;
        this._closed = false;
        this._activeResponses = new Set();
        this._outstanding = new Set();
        this._toolTimers = new Map();
        this._responseWanted = false;
        this._toolResultTimeoutMs = options.toolResultTimeoutMs ?? 30000;
        ws.on('message', (raw) => this._onProvider(raw));
        ws.on('close', (code, reason) => { this._closed = true; this.emit('close', { code, reason: reason?.toString?.() ?? '' }); });
        ws.on('error', (err) => this.emit('event', { type: 'error', message: 'Provider WebSocket error.', details: err.message }));
    }

    /** Bytes queued towards the provider. */
    get bufferedAmount() { return this._ws.bufferedAmount ?? 0; }

    _sendJson(payload) {
        if (this._ws.readyState === 1) this._ws.send(JSON.stringify(payload));
    }

    /** @throws {Error} on an invalid client event (the transport answers with an `error` event). */
    send(event) {
        switch (event?.type) {
            case 'audio.input':
                if (!event.audio) throw new Error('Missing audio field.');
                return this._sendJson({ type: 'input_audio_buffer.append', audio: event.audio });
            case 'audio.commit': return this._sendJson({ type: 'input_audio_buffer.commit' });
            case 'audio.clear': return this._sendJson({ type: 'input_audio_buffer.clear' });
            case 'response.create': return this._askForResponse();
            case 'response.cancel': return this._sendJson({ type: 'response.cancel' });
            case 'conversation.item.truncate':
                if (!event.itemId) throw new Error('itemId is required for conversation.item.truncate.');
                if (!Number.isFinite(event.audioEndMs)) throw new Error('audioEndMs is required for conversation.item.truncate.');
                return this._sendJson({ type: 'conversation.item.truncate', item_id: event.itemId, content_index: event.contentIndex || 0, audio_end_ms: Math.max(0, Math.floor(event.audioEndMs)) });
            case 'assistant.text':
                if (!event.text || !String(event.text).trim()) throw new Error('Missing text field for assistant.text.');
                return this._sendJson({ type: 'response.create', response: { output_modalities: ['audio'], instructions: sayExactly(event.text, event.language) } });
            case 'session.update': {
                // Mid-call change of what the model does (e.g. "pause" the conversation): instructions,
                // tools, tool choice, output modalities. The gateway already checked the instructions
                // (RealtimeService → Secure Data BLOCK / guardrails).
                const session = { type: 'realtime' };
                if (typeof event.instructions === 'string' && event.instructions) session.instructions = event.instructions;
                if (Array.isArray(event.tools)) { session.tools = toTools(event.tools); session.tool_choice = event.toolChoice || 'auto'; }
                else if (event.toolChoice) session.tool_choice = event.toolChoice;
                if (Array.isArray(event.outputModalities) && event.outputModalities.length) session.output_modalities = event.outputModalities;
                if (Object.keys(session).length === 1) throw new Error('session.update needs instructions, tools, toolChoice or outputModalities.');
                Object.assign(this._options, {
                    ...(session.instructions ? { instructions: session.instructions } : {}),
                    ...(Array.isArray(event.tools) ? { tools: event.tools } : {}),
                });
                return this._sendJson({ type: 'session.update', session });
            }
            case 'tool.result': {
                if (!event.callId) throw new Error('callId is required for tool.result.');
                // A call nobody waits for (answered twice, or already failed by the timer) is ignored:
                // a second output for the same call is an error upstream.
                if (!this._outstanding.has(event.callId)) return undefined;
                const value = event.result !== undefined ? event.result : event.output;
                const output = typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value);
                this._answerTool(event.callId, output);
                if (event.respond !== false) this._askForResponse();
                return undefined;
            }
            default:
                throw new Error(`Unsupported event type: ${event?.type}`);
        }
    }

    _askForResponse() {
        if (this._activeResponses.size || this._outstanding.size) { this._responseWanted = true; return; }
        this._responseWanted = false;
        this._sendJson({ type: 'response.create' });
    }

    _answerTool(callId, output) {
        this._sendJson({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output } });
        this._outstanding.delete(callId);
        clearTimeout(this._toolTimers.get(callId));
        this._toolTimers.delete(callId);
    }

    _expectToolResult(call) {
        if (!call.call_id || TOOLS_WITHOUT_RESULT.has(call.name)) return;
        this._outstanding.add(call.call_id);
        const timer = setTimeout(() => {
            this._toolTimers.delete(call.call_id);
            if (!this._outstanding.has(call.call_id) || this._closed) return;
            this._out({ type: 'error', code: 'TOOL_RESULT_TIMEOUT', message: `no result for tool ${call.name} (${call.call_id}) — the model was told it is unknown` });
            this._answerTool(call.call_id, JSON.stringify({ status: 'UNKNOWN', message: 'The action did not answer in time and its result is unknown. Do NOT tell the customer it was done.' }));
            this._askForResponse();
        }, this._toolResultTimeoutMs);
        timer.unref?.();
        this._toolTimers.set(call.call_id, timer);
    }

    close() {
        for (const t of this._toolTimers.values()) clearTimeout(t);
        this._toolTimers.clear();
        if (this._closed) return;
        this._closed = true;
        try { if (this._ws.readyState === 0 || this._ws.readyState === 1) this._ws.close(); } catch { /* ignore */ }
    }

    _out(e) { this.emit('event', e); }

    _onProvider(raw) {
        let ev;
        try { ev = JSON.parse(raw.toString()); } catch { return this._out({ type: 'error', message: 'Invalid provider JSON message.' }); }
        const o = this._options;
        switch (ev.type) {
            case 'session.created':
            case 'session.updated':
                return this._out({ type: 'provider.session.updated', providerEventType: ev.type });
            case 'response.output_audio.delta':
            case 'response.audio.delta':
                return this._out({ type: 'audio.output', audio: ev.delta, responseId: ev.response_id, itemId: ev.item_id, contentIndex: ev.content_index || 0, sampleRate: o.outputSampleRate ?? 24000, format: o.outputAudioFormat ?? 'pcm16' });
            case 'response.output_audio.done':
            case 'response.audio.done':
                return this._out({ type: 'audio.done', responseId: ev.response_id, itemId: ev.item_id, contentIndex: ev.content_index || 0 });
            case 'response.output_audio_transcript.delta':
            case 'response.audio_transcript.delta':
                return this._out({ type: 'assistant.transcript.delta', text: ev.delta });
            case 'response.output_audio_transcript.done':
            case 'response.audio_transcript.done':
                return ev.transcript ? this._out({ type: 'assistant.transcript.final', text: ev.transcript }) : undefined;
            case 'conversation.item.input_audio_transcription.delta':
                return this._out({ type: 'user.transcript.delta', text: ev.delta });
            case 'conversation.item.input_audio_transcription.completed':
                return this._out({ type: 'user.transcript.final', text: ev.transcript });
            case 'response.output_text.delta':
            case 'response.text.delta':
                return this._out({ type: 'text.delta', text: ev.delta });
            case 'response.created':
                this._activeResponses.add(ev.response?.id || '_');
                return this._out({ type: 'response.created', responseId: ev.response?.id, response: ev.response });
            case 'response.output_item.done': {
                // earlyToolCalls: a function call is announced as soon as its item is complete, not at
                // response.done (the client can start the action while the model still speaks). Its
                // result is expected from now on; the next response still waits for this one to end.
                const item = ev.item;
                if (!o.earlyToolCalls || item?.type !== 'function_call' || !item.name || this._announced.has(item.call_id)) {
                    return this._out({ type: 'provider.event', providerEventType: ev.type, event: ev });
                }
                this._announced.add(item.call_id);
                this._expectToolResult(item);
                return this._out({ type: 'conversation.action', action: { name: item.name, callId: item.call_id, itemId: item.id, arguments: parseArgs(item.arguments) }, responseId: ev.response_id, provider: 'openai' });
            }
            case 'response.done': {
                const response = ev.response ?? {};
                this._activeResponses.delete(response.id || '_');
                const calls = (Array.isArray(response.output) ? response.output : []).filter(i => i?.type === 'function_call' && i.name);
                for (const c of calls) {
                    if (this._announced.delete(c.call_id)) continue; // already announced at output_item.done
                    this._expectToolResult(c);
                    this._out({ type: 'conversation.action', action: { name: c.name, callId: c.call_id, itemId: c.id, arguments: parseArgs(c.arguments) }, responseId: response.id, provider: 'openai' });
                }
                if (response.usage) this.emit('usage', { responseId: response.id, usage: normalizeUsage(response.usage) });
                // A response asked for while this one was being said goes now (after this event is handled).
                if (!this._activeResponses.size && this._responseWanted) setImmediate(() => this._askForResponse());
                return this._out({ type: 'response.done', responseId: response.id, status: response.status, statusDetails: response.status_details, hasFunctionCalls: calls.length > 0, functionCallCount: calls.length, response });
            }
            case 'input_audio_buffer.speech_started':
                return this._out({ type: 'speech.started', audioStartMs: ev.audio_start_ms, itemId: ev.item_id });
            case 'input_audio_buffer.speech_stopped':
                return this._out({ type: 'speech.stopped', audioEndMs: ev.audio_end_ms, itemId: ev.item_id });
            case 'error':
                return this._out({ type: 'error', message: ev.error?.message || 'Provider error.', details: ev.error });
            default:
                return this._out({ type: 'provider.event', providerEventType: ev.type, event: ev });
        }
    }
}

module.exports = { OpenAiRealtimeSession, sessionConfig, normalizeUsage };
