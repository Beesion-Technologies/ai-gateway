// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { EventEmitter } = require('events');
const { parseGatewayFormat, parseElevenLabsFormat, createAudioConverter } = require('./audioFormats.js');
const { VOICE_ID_PATTERN } = require('./voiceId.js');
const farewellSpeech = require('./farewellSpeech.js');
const log = require('../../../../../application/helper/Log.js').get('ElevenLabs');

/**
 * ElevenLabsRealtimeSession — one realtime conversation with an ElevenLabs agent (Conversational
 * AI WebSocket), behind the gateway's IRealtimeSession port (same contract as
 * OpenAiRealtimeSession): `send(event)` takes the canonical client events, `'event'` emits the
 * canonical server events, `'usage'` the minutes of conversation, `'close'` { code, reason }.
 * So the transport and its clients do not care which provider is behind.
 *
 * What is different from OpenAI Realtime, and handled here:
 *  - The agent (voice, LLM, tools) lives in the ElevenLabs dashboard. What
 *    changes per call is sent as overrides: prompt, greeting, language, voice.
 *  - ElevenLabs starts the conversation, and speaks, as soon as the
 *    connection opens: overrides sent later are ignored. So the conversation
 *    is initiated at once, with the greeting the caller announced
 *    (session.start firstMessage) as first message, and the agent's audio is
 *    held until the caller asks for the greeting (assistant.text), which is
 *    its signal that it can play audio.
 *  - Audio formats are the agent's, reported at the start; they are converted
 *    to and from the ones the caller declared.
 *  - Turns and interruptions are decided by ElevenLabs. Its events are mapped
 *    to the same response / audio / speech events OpenAI produces; the client's
 *    audio.commit / audio.clear / response.create / response.cancel /
 *    conversation.item.truncate have no meaning here and are ignored.
 *  - Tools: the tools of the agent are registered in ElevenLabs as CLIENT tools
 *    (see scripts/sync-elevenlabs-tools.js), so the agent calls them through this
 *    connection. Each call goes to the caller as a conversation.action and
 *    waits for its tool.result; the agent keeps the turn until then and
 *    continues by itself. A call nobody answers is failed after
 *    toolResultTimeoutMs, so the agent never waits for ever.
 *  - Closing a call: the agent calls the client tool end_conversation. See
 *    _onToolCall: the farewell is spoken by us (text-to-speech with the voice of
 *    the agent), what the agent says after the tool call is dropped, and the
 *    call is never let go before the farewell was heard. As soon as the agent
 *    has nothing more to say, its conversation is left (_hangUpAgent): while it
 *    stays open its model keeps going — every turn billed — and the minutes
 *    keep counting. The caller's session stays open until the farewell is over.
 *  - Billing: ElevenLabs bills minutes of conversation, not tokens. The session
 *    emits 'usage' with `audioDurationSeconds` (tokens 0) every usageIntervalMs
 *    and at the end, priced with `price.audioPerMinute`.
 */

const END_TOOL_NAME = 'end_conversation';
const SUBSTANTIAL_SPEECH_CHARS = 40;
const SPOKE_THIS_TURN_AUDIO_CHUNKS = 3;
const RECENT_SPEECH_MS = 8000;
const OPEN = 1;
const CONNECTING = 0;

// What the caller must not receive before it asked for the greeting.
const HELD_EVENT_TYPES = new Set([
    'response.created',
    'audio.output',
    'audio.done',
    'response.done',
    'assistant.transcript.final',
]);

// ElevenLabs accepts a bounded list of short keywords.
const MAX_ASR_KEYWORDS = 50;
const MAX_ASR_KEYWORD_LENGTH = 50;

/** The expected names/words of the call as the list ElevenLabs accepts (strings, trimmed, unique case-insensitively, bounded). */
function sanitizeAsrKeywords(keywords) {
    if (!Array.isArray(keywords)) return [];
    const unique = new Map();
    for (const keyword of keywords) {
        const text = typeof keyword === 'string' ? keyword.trim().slice(0, MAX_ASR_KEYWORD_LENGTH) : '';
        if (text && !unique.has(text.toLowerCase())) unique.set(text.toLowerCase(), text);
    }
    return [...unique.values()].slice(0, MAX_ASR_KEYWORDS);
}

function normalizeLanguage(language) {
    const code = String(language || '').trim().toLowerCase().slice(0, 2);
    return /^[a-z]{2}$/.test(code) ? code : null;
}

/** Client formats (what the caller sends / wants back). Throws on one that can't be converted. */
function clientFormats(options, pcmSampleRate = 24000) {
    const inputName = options.inputAudioFormat || 'pcm16';
    const outputName = options.outputAudioFormat || 'pcm16';
    return {
        input: parseGatewayFormat(inputName, pcmSampleRate),
        output: parseGatewayFormat(outputName, pcmSampleRate),
        outputName,
    };
}

class ElevenLabsRealtimeSession extends EventEmitter {

    /**
     * Connects to the agent and starts the conversation.
     * @param {object} p
     * @param {string} p.url - wss …/v1/convai/conversation?agent_id=…
     * @param {object} p.headers - { 'xi-api-key': … }
     * @param {object} p.options - start options (+ agentId)
     * @param {object} p.config - adapter config + apiKey (REST calls of the farewell)
     * @param {AbortSignal} [p.signal]
     * @param {Function} [p.WebSocket] - tests
     */
    static async open({ url, headers, options, config, signal, WebSocket = require('ws') }) {
        const formats = clientFormats(options, config.pcmSampleRate); // before connecting: fails fast
        if (signal?.aborted) throw Object.assign(new Error('ElevenLabs session open timed out'), { name: 'AbortError' });
        const ws = new WebSocket(url, { headers });
        ws.on('error', () => { }); // one that arrives after it was opened, or given up, must not end the process
        const timeoutMs = config.connectTimeoutMs ?? 10000;
        await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', onAbort);
                if (err) { try { ws.terminate?.(); } catch { /* ignore */ } reject(err); } else resolve();
            };
            const onAbort = () => done(Object.assign(new Error('ElevenLabs session open timed out'), { name: 'AbortError' }));
            const timer = setTimeout(() => done(Object.assign(new Error(`ElevenLabs did not accept the connection within ${timeoutMs} ms.`), { name: 'TimeoutError', code: 'ETIMEDOUT' })), timeoutMs);
            signal?.addEventListener?.('abort', onAbort, { once: true });
            ws.once('open', () => done());
            // 401/403: bad key, no permission or no credits left.
            ws.once('unexpected-response', (_req, res) => done(Object.assign(
                new Error(`ElevenLabs rejected the connection (HTTP ${res.statusCode}). Check the API key, its permissions and the plan.`),
                { status: res.statusCode, headers: res.headers })));
            ws.once('error', (err) => done(err));
        });
        const session = new ElevenLabsRealtimeSession(ws, options, config, formats);
        session.start();
        return session;
    }

    constructor(ws, options = {}, config = {}, formats = null) {
        super();
        this.ws = ws;
        this.options = options;
        this.config = {
            greetingHoldMs: 6000, farewellDeadlineMs: 10000, toolResultTimeoutMs: 20000,
            audioIdleMs: 700, audioMaxIdleMs: 2000, usageIntervalMs: 60000, ...config,
        };
        this.model = options.model || 'elevenlabs-agent';

        // Formats the caller declared (what it sends and wants back).
        const f = formats ?? clientFormats(options, this.config.pcmSampleRate);
        this.clientInput = f.input;
        this.clientOutput = f.output;
        this.clientOutputName = f.outputName;

        this.closed = false;
        this.initiated = false;

        // Greeting hold: see the header.
        this.holding = false;
        this.held = [];
        this.holdTimer = null;

        this.convertInput = null;
        this.convertOutput = null;
        this.conversationId = null;

        this.response = null;
        this.responseSeq = 0;
        this.lastInterruptId = 0;
        this.lastUserTranscriptAt = 0;
        this.lastAgentText = null;
        this.end = null;
        this.agentHungUp = false;

        // Tool calls of the agent waiting for their result (callId -> { name, at }).
        this.pendingTools = new Map();

        this.timers = new Set();
        this.idleTimer = null;

        // Billing: minutes of conversation since the connection opened.
        this._billedFrom = Date.now();
        this._usageSeq = 0;
        this._usageDone = false;
        this._usageTimer = null;
    }

    /** Bytes queued towards the provider. */
    get bufferedAmount() { return this.ws.bufferedAmount ?? 0; }

    /** Every event for the caller goes through here. */
    _out(event) {
        if (this.holding && HELD_EVENT_TYPES.has(event.type)) {
            this.held.push(event);
            return;
        }
        this.emit('event', event);
    }

    start() {
        const firstMessage = String(this.options.firstMessage || '').trim();

        this.ws.on('message', (raw) => this._onProvider(raw));
        this.ws.on('error', (err) => this.emit('event', { type: 'error', message: 'Provider WebSocket error.', details: err.message }));

        // ElevenLabs gives the reason a conversation is refused only in the
        // close of the connection (1008: an override not allowed, no credits...).
        // Without this the caller would only see that the provider closed.
        this.ws.on('close', (code, reason) => {
            const text = reason ? reason.toString() : '';
            if (this.agentHungUp && !this.closed) {
                // We left the agent's conversation: its minutes stop here, but the caller's
                // session goes on (the farewell is ours and may still be playing).
                this._emitUsage(true);
                return;
            }
            const wasClosed = this.closed;
            this._stopTimers();
            this._emitUsage(true);
            if (!wasClosed && code !== 1000 && code !== 1005) {
                log.error('conversation closed by ElevenLabs', { code, reason: text, conversationId: this.conversationId });
                this.emit('event', {
                    type: 'error',
                    message: `ElevenLabs closed the conversation (${code}): ${text || 'no reason given'}`,
                    details: { code, reason: text },
                });
            }
            this.closed = true;
            this.emit('close', { code, reason: text });
        });

        // Immediately: ElevenLabs does not wait for us.
        this._initiate(firstMessage);

        if (firstMessage) {
            this.holding = true;
            this.holdTimer = this._later(() => this._releaseHeld('hold timeout'), this.config.greetingHoldMs);
        }

        if (this.config.usageIntervalMs > 0) {
            this._usageTimer = setInterval(() => this._emitUsage(false), this.config.usageIntervalMs);
            this._usageTimer.unref?.();
        }
    }

    /** The caller can play audio now: hand over what the agent already said. */
    _releaseHeld(reason) {
        if (!this.holding) return;
        this.holding = false;
        clearTimeout(this.holdTimer);
        log.debug('releasing held events', { reason, count: this.held.length });
        const held = this.held;
        this.held = [];
        for (const event of held) this.emit('event', event);
    }

    // ---------------------------------------------------------------- caller -> ElevenLabs

    /** @throws {Error} on an invalid client event (the transport answers with an `error` event). */
    send(event) {
        switch (event?.type) {
            case 'audio.input':
                if (!event.audio) throw new Error('Missing audio field.');
                return this._onClientAudio(event.audio);
            // ElevenLabs commits turns, answers and truncates interruptions itself.
            case 'audio.commit':
            case 'audio.clear':
            case 'response.create':
            case 'response.cancel':
            case 'conversation.item.truncate':
                return undefined;
            case 'assistant.text':
                if (!event.text || !String(event.text).trim()) throw new Error('Missing text field for assistant.text.');
                this.sendAssistantText(event.text);
                return undefined;
            case 'session.update':
                throw new Error('session.update is not supported with ElevenLabs agents (their prompt and tools live in the agent)');
            case 'tool.result': {
                if (!event.callId) throw new Error('callId is required for tool.result.');
                const result = event.result !== undefined ? event.result : event.output;
                this.sendToolResult({ callId: event.callId, result: result === undefined ? null : result, isError: event.isError === true });
                return undefined;
            }
            default:
                throw new Error(`Unsupported event type: ${event?.type}`);
        }
    }

    /**
     * The only two things the caller asks the assistant to say are the greeting
     * and the farewell. OpenAI makes a new response out of them. Here the
     * greeting is the first message of the conversation, already sent when it
     * started: asking for it only means "I can play audio now". The farewell is
     * the agent's own (see _onToolCall).
     */
    sendAssistantText(text) {
        if (this.closed || !text || !String(text).trim()) return false;
        if (this.holding) {
            this._releaseHeld('greeting requested');
            return true;
        }
        if (this.end) {
            this._onFarewellRequested();
            return true;
        }
        log.debug('assistant.text ignored: the agent decides what to say once the call started');
        return true;
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this._stopTimers();
        this._emitUsage(true);
        if (this.ws.readyState === OPEN || this.ws.readyState === CONNECTING) {
            try { this.ws.close(); } catch { /* ignore */ }
        }
    }

    _stopTimers() {
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        clearTimeout(this.idleTimer);
        if (this._usageTimer) { clearInterval(this._usageTimer); this._usageTimer = null; }
    }

    /** Minutes of conversation since the last report, for the gateway's accounting (cost, budgets). */
    _emitUsage(final) {
        if (this._usageDone) return;
        if (final) this._usageDone = true;
        const now = Date.now();
        const seconds = Math.round((now - this._billedFrom)) / 1000;
        if (seconds <= 0) return;
        this._billedFrom = now;
        this._usageSeq += 1;
        this.emit('usage', {
            responseId: `el_usage_${this._usageSeq}`,
            usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 0, audioDurationSeconds: seconds,
                // ElevenLabs' own id of the conversation: its reported cost is read with it afterwards
                ...(this.conversationId ? { providerSessionId: this.conversationId } : {}) },
        });
    }

    _initiate(firstMessage) {
        if (this.initiated || this.closed) return;
        this.initiated = true;

        const agent = { first_message: firstMessage || '' };
        if (this.options.instructions) agent.prompt = { prompt: this.options.instructions };
        const language = normalizeLanguage(this.options.transcriptionLanguage || this.options.language);
        if (language) agent.language = language;

        const override = { agent };
        // OpenAI voice names (alloy, cedar...) mean nothing here: only a real
        // ElevenLabs voice id is forwarded, otherwise the agent keeps its own.
        if (VOICE_ID_PATTERN.test(String(this.options.voice || ''))) override.tts = { voice_id: this.options.voice };
        // Expected names of the call, only for agents that allow the override (see the adapter's asrKeywords).
        const asrKeywords = this.config.sendAsrKeywords ? sanitizeAsrKeywords(this.options.transcriptionKeywords) : [];
        if (asrKeywords.length) override.asr = { keywords: asrKeywords };

        this._sendWs({ type: 'conversation_initiation_client_data', conversation_config_override: override });

        log.info('conversation initiated', {
            agentId: this.options.agentId,
            overrides: [...Object.keys(agent), ...(override.tts ? ['tts.voice_id'] : []), ...(override.asr ? ['asr.keywords'] : [])],
            asrKeywords: asrKeywords.length,
            firstMessageChars: agent.first_message.length,
            promptChars: agent.prompt ? agent.prompt.prompt.length : 0,
            language: agent.language || null,
        });
    }

    _onClientAudio(base64Audio) {
        // Until the agent reported its format there is nothing to convert to.
        if (!this.convertInput || !base64Audio) return;
        const converted = this.convertInput(Buffer.from(base64Audio, 'base64'));
        if (converted.length > 0) this._sendWs({ user_audio_chunk: converted.toString('base64') });
    }

    // ---------------------------------------------------------------- ElevenLabs -> caller

    /** Translates one ElevenLabs message. */
    _onProvider(rawMessage) {
        // Left the conversation: whatever was still in flight (a late tool call, a status line) is dropped.
        if (this.agentHungUp) return;
        let event;
        try {
            event = JSON.parse(rawMessage.toString());
        } catch {
            this._out({ type: 'error', message: 'Invalid provider JSON message.' });
            return;
        }

        switch (event.type) {
            case 'conversation_initiation_metadata':
                this._onMetadata(event.conversation_initiation_metadata_event || {});
                return;

            case 'audio':
                this._onAudio(event.audio_event || {});
                return;

            case 'user_transcript': {
                const text = event.user_transcription_event?.user_transcript;
                this.lastUserTranscriptAt = Date.now();
                if (text) this._out({ type: 'user.transcript.final', text });
                return;
            }

            case 'agent_response': {
                const text = event.agent_response_event?.agent_response;
                // Same as its audio: what the agent says after end_conversation was
                // never heard, so it must not be recorded as said.
                if (this._agentMuted()) return;
                if (text) {
                    this.lastAgentText = { text, at: Date.now() };
                    this._out({ type: 'assistant.transcript.final', text });
                }
                if (this.response) {
                    this.response.textSeen = true;
                    this._armIdleTimer();
                }
                return;
            }

            case 'agent_response_complete':
                this._finishResponse('completed');
                return;

            case 'interruption': {
                const interruption = event.interruption_event || {};
                this.lastInterruptId = Number(interruption.event_id) || this.lastInterruptId;
                this._out({ type: 'speech.started' });
                this._finishResponse('cancelled');
                return;
            }

            case 'ping': {
                const ping = event.ping_event || {};
                this._later(() => this._sendWs({ type: 'pong', event_id: ping.event_id }), Number(ping.ping_ms) || 0);
                return;
            }

            case 'client_tool_call':
                this._onToolCall(event.client_tool_call || {});
                return;

            case 'client_error': {
                const error = event.error_event || {};
                this._out({ type: 'error', message: error.message || 'Provider error.', details: error });
                return;
            }

            default:
                // vad_score, tool traces, context usage...: nothing to do.
                log.debug('provider event ignored', { type: event.type });
        }
    }

    _onMetadata(metadata) {
        let agentInput;
        let agentOutput;
        try {
            agentInput = parseElevenLabsFormat(metadata.user_input_audio_format);
            agentOutput = parseElevenLabsFormat(metadata.agent_output_audio_format);
        } catch (error) {
            this._out({ type: 'error', message: `ElevenLabs agent audio format not supported: ${error.message}`, details: metadata });
            this.close();
            return;
        }

        this.conversationId = metadata.conversation_id || null;
        log.info('conversation started', {
            conversationId: this.conversationId,
            agentInput: metadata.user_input_audio_format,
            agentOutput: metadata.agent_output_audio_format,
        });

        this.convertInput = createAudioConverter(this.clientInput, agentInput);
        this.convertOutput = createAudioConverter(agentOutput, this.clientOutput);

        this._out({
            type: 'provider.session.updated',
            providerEventType: 'conversation_initiation_metadata',
            conversationId: this.conversationId,
            userInputAudioFormat: metadata.user_input_audio_format,
            agentOutputAudioFormat: metadata.agent_output_audio_format,
        });
    }

    // ---------------------------------------------------------------- responses

    _onAudio(audio) {
        const eventId = Number(audio.event_id);
        // Audio of a response that was interrupted can still be in flight.
        if (Number.isFinite(eventId) && eventId <= this.lastInterruptId) return;
        if (!audio.audio_base_64 || !this.convertOutput) return;
        // After end_conversation the farewell is ours: whatever the agent says
        // on its own (a status line, "are you there?") must not reach the caller.
        if (this._agentMuted()) return;

        if (!this.response) this._startResponse();

        const converted = this.convertOutput(Buffer.from(audio.audio_base_64, 'base64'));
        const response = this.response;
        response.audioChunks += 1;

        if (converted.length > 0) {
            this._out({
                type: 'audio.output',
                audio: converted.toString('base64'),
                responseId: response.id,
                itemId: response.id,
                contentIndex: 0,
                sampleRate: this.clientOutput.rate,
                format: this.clientOutputName,
            });
        }

        if (audio.is_final === true) this._finishResponse('completed');
        else this._armIdleTimer();
    }

    _startResponse() {
        this.responseSeq += 1;
        this.response = { id: `el_resp_${this.responseSeq}`, audioChunks: 0, textSeen: false, startedAt: Date.now() };
        this._out({ type: 'response.created', responseId: this.response.id, response: { id: this.response.id } });
    }

    _armIdleTimer() {
        clearTimeout(this.idleTimer);
        if (!this.response) return;
        const { audioIdleMs, audioMaxIdleMs } = this.config;
        const wait = this.response.textSeen ? audioIdleMs : audioMaxIdleMs;
        this.idleTimer = this._later(() => this._finishResponse('completed'), wait);
    }

    _finishResponse(status) {
        if (!this.response) return;
        const { id } = this.response;
        clearTimeout(this.idleTimer);
        this.response = null;
        this.lastResponseEndedAt = Date.now();

        this._out({ type: 'audio.done', responseId: id, itemId: id, contentIndex: 0 });
        this._out({ type: 'response.done', responseId: id, status, hasFunctionCalls: false, functionCallCount: 0, response: { id, status } });

        if (this.end && this.end.closedByAgent && id === this.end.closingResponseId) {
            this.end.agentDone = true;
            this._hangUpAgent();
        }

        if (this.end && !this.end.finished && this.end.markerId && this.end.closedByAgent) {
            // The agent had already said its closing: now it is over.
            this._emitFarewellDone();
        }
    }

    // ---------------------------------------------------------------- closing the call

    /**
     * The agent called end_conversation. What has to hold, whatever the agent
     * does next:
     *   1. the caller always learns about it (conversation.action);
     *   2. the customer hears one farewell: the agent's own closing if it already
     *      said one in this turn, else the farewellMessage the agent wrote, which
     *      we speak with its voice (ElevenLabs gives the model a generic
     *      "Tool called successfully" and it would improvise a status line);
     *   3. nothing else the agent says reaches the caller;
     *   4. the caller is told the farewell is over (audio.done) only when it
     *      really is, so the call is not hung up before the farewell was heard,
     *      and a farewell that cannot be spoken ends the call silently rather
     *      than with a narration.
     */
    _onToolCall(call) {
        const name = call.tool_name;
        const callId = call.tool_call_id;

        if (name !== END_TOOL_NAME) {
            this._onActionToolCall(name, callId, call.parameters || {});
            return;
        }

        if (this.end) {
            this._toolResult(callId, 'ok', false);
            return;
        }

        const parameters = call.parameters || {};
        const closedByAgent = this._agentClosedThisTurn();
        const language = normalizeLanguage(this.options.transcriptionLanguage || this.options.language);
        const farewell = String(parameters.farewellMessage || '').trim() || farewellSpeech.defaultFarewell(language);

        this.end = {
            callId,
            farewell,
            closedByAgent,
            closingResponseId: closedByAgent && this.response ? this.response.id : null,
            agentDone: closedByAgent && !this.response,
            markerId: null,
            requested: false,
            audio: null,
            audioSettled: closedByAgent,
            finished: false,
        };

        this._out({ type: 'conversation.action', action: { name, callId, itemId: callId, arguments: parameters }, provider: 'elevenlabs' });

        this._toolResult(callId, 'ok', false);

        if (!closedByAgent) {
            // Whatever the agent was saying is not the farewell: cut it.
            this._finishResponse('cancelled');
            this._prepareFarewellAudio(farewell, language);
            this._hangUpAgent();
        } else if (this.end.agentDone) {
            this._hangUpAgent();
        }

        // Never leave the caller waiting for ever (it would hang up in silence).
        this._later(() => this._forceFarewellEnd(), this.config.farewellDeadlineMs);
    }

    /**
     * A tool of the call (anything but end_conversation). The caller runs it and
     * answers with tool.result; the agent waits for that.
     */
    _onActionToolCall(name, callId, parameters) {
        if (this.end) {
            // The call is closing: nothing new can be started.
            this._toolResult(callId, 'The call is ending: this action was not executed.', true);
            return;
        }

        this.pendingTools.set(callId, { name, at: Date.now() });
        this._out({ type: 'conversation.action', action: { name, callId, itemId: callId, arguments: parameters }, provider: 'elevenlabs' });

        this._later(() => {
            if (!this.pendingTools.has(callId)) return;
            log.error('tool result never arrived, failing the call of the tool', { name, callId });
            this.pendingTools.delete(callId);
            this._toolResult(callId, 'The action did not answer in time. Its result is unknown.', true);
        }, this.config.toolResultTimeoutMs || 20000);
    }

    /** The result of a tool call (tool.result from the caller): the agent continues with it. */
    sendToolResult({ callId, result, isError }) {
        if (!this.pendingTools.has(callId)) {
            // Answered twice, or after the agent was already told it timed out.
            log.debug('tool result for an unknown or closed call ignored', { callId });
            return;
        }
        this.pendingTools.delete(callId);
        this._toolResult(callId, typeof result === 'string' ? result : JSON.stringify(result), isError === true);
    }

    /**
     * The agent has nothing more to say: leave its conversation now (after the tool result went out).
     * While it stays open the model keeps going — empty answers, end_conversation again and again
     * (24 calls in 14 s were seen with ai-gateway), each billed as an LLM turn — and the minutes of
     * conversation keep counting. The farewell is played from here, not from ElevenLabs.
     */
    _hangUpAgent() {
        if (this.agentHungUp) return;
        this.agentHungUp = true;
        for (const [callId] of this.pendingTools) this.pendingTools.delete(callId);
        log.info('leaving the ElevenLabs conversation: the agent has nothing more to say', { conversationId: this.conversationId });
        if (this.ws.readyState === OPEN || this.ws.readyState === CONNECTING) {
            try { this.ws.close(1000, 'call ended'); } catch { /* ignore */ }
        }
    }

    _agentMuted() {
        return Boolean(this.end && (!this.end.closedByAgent || this.end.agentDone));
    }

    /** Did the agent already say its closing, in the turn of this tool call? */
    _agentClosedThisTurn() {
        const spokenText = this.lastAgentText
            && this.lastAgentText.at >= this.lastUserTranscriptAt
            && Date.now() - this.lastAgentText.at < RECENT_SPEECH_MS
            && this.lastAgentText.text.length >= SUBSTANTIAL_SPEECH_CHARS;
        const speakingNow = this.response
            && this.response.startedAt >= this.lastUserTranscriptAt
            && this.response.audioChunks >= SPOKE_THIS_TURN_AUDIO_CHUNKS;
        return Boolean(spokenText || speakingNow);
    }

    /** Speaks the farewell with the voice of the agent, in the format the caller plays. */
    async _prepareFarewellAudio(text, language) {
        const end = this.end;
        const startedAt = Date.now();
        try {
            const voiceId = await farewellSpeech.resolveVoiceId({ agentId: this.options.agentId, voice: this.options.voice, config: this.config });
            const outputFormat = farewellSpeech.pickTtsFormat(this.clientOutput);
            const raw = await farewellSpeech.synthesize({ text, voiceId, language, outputFormat, config: this.config });
            const convert = createAudioConverter(parseElevenLabsFormat(outputFormat), this.clientOutput);
            end.audio = convert(raw);
            log.info('farewell synthesized', { chars: text.length, bytes: end.audio.length, ms: Date.now() - startedAt });
        } catch (error) {
            // The call still ends, in silence: better than a status narration.
            log.error('farewell could not be synthesized, ending the call without it', { message: error.message });
        }
        end.audioSettled = true;
        this._playFarewell();
    }

    /** Plays the farewell once the caller asked for it and its audio is ready (or failed). */
    _playFarewell() {
        const end = this.end;
        if (!end || end.closedByAgent || end.finished || this.closed || !end.requested || !end.audioSettled) return;

        if (end.audio && end.audio.length > 0) {
            // Half a second of audio per message.
            const bytesPerSecond = this.clientOutput.codec === 'ulaw' ? this.clientOutput.rate : this.clientOutput.rate * 2;
            const chunkBytes = Math.max(2, Math.floor(bytesPerSecond / 2) & ~1);
            for (let offset = 0; offset < end.audio.length; offset += chunkBytes) {
                this._out({
                    type: 'audio.output',
                    audio: end.audio.subarray(offset, offset + chunkBytes).toString('base64'),
                    responseId: end.markerId,
                    itemId: end.markerId,
                    contentIndex: 0,
                    sampleRate: this.clientOutput.rate,
                    format: this.clientOutputName,
                });
            }
            this._out({ type: 'assistant.transcript.final', text: end.farewell });
        }

        this._emitFarewellDone();
    }

    /** The caller asked for the farewell (it does right after conversation.action). */
    _onFarewellRequested() {
        const end = this.end;
        if (!end || end.markerId) return;

        // The caller waits for "the farewell response" to end: this is it.
        end.markerId = 'el_farewell';
        end.requested = true;
        this._out({ type: 'response.created', responseId: end.markerId, response: { id: end.markerId } });

        if (end.closedByAgent) {
            // The farewell is what the agent already said: it ends when its audio does.
            if (!this.response) this._emitFarewellDone();
            return;
        }

        this._playFarewell();
    }

    _emitFarewellDone() {
        const { markerId } = this.end;
        if (this.end.finished) return;
        this.end.finished = true;
        this._out({ type: 'audio.done', responseId: markerId, itemId: markerId, contentIndex: 0 });
        this._out({
            type: 'response.done',
            responseId: markerId,
            status: 'completed',
            hasFunctionCalls: false,
            functionCallCount: 0,
            response: { id: markerId, status: 'completed' },
        });
    }

    _forceFarewellEnd() {
        if (!this.end || this.end.finished || this.closed) return;
        log.debug('farewell deadline reached: letting the call go');
        if (this.response) this._finishResponse('completed');
        if (this.end.finished) return;
        if (!this.end.markerId) {
            this.end.markerId = 'el_farewell';
            this._out({ type: 'response.created', responseId: this.end.markerId, response: { id: this.end.markerId } });
        }
        this._emitFarewellDone();
    }

    _toolResult(callId, result, isError) {
        if (!callId) return;
        const message = { type: 'client_tool_result', tool_call_id: callId, result, is_error: isError };
        if (isError) message.error_type = 'external_client';
        this._sendWs(message);
    }

    // ---------------------------------------------------------------- plumbing

    _later(fn, ms) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (!this.closed) fn();
        }, ms);
        this.timers.add(timer);
        return timer;
    }

    _sendWs(payload) {
        if (this.ws.readyState === OPEN) this.ws.send(JSON.stringify(payload));
    }
}

module.exports = { ElevenLabsRealtimeSession, END_TOOL_NAME, VOICE_ID_PATTERN, clientFormats, sanitizeAsrKeywords };
