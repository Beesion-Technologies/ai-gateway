// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../../application/helper/GatewayError.js');
const { CONTENT_TYPES, pcmToWav } = require('./base/Speech.js');
const { ElevenLabsRealtimeSession } = require('./realtime/elevenlabs/ElevenLabsRealtimeSession.js');
const { VOICE_ID_PATTERN } = require('./realtime/elevenlabs/voiceId.js');
const farewellSpeech = require('./realtime/elevenlabs/farewellSpeech.js');
const { fetchConversation, interpretConversation } = require('./realtime/elevenlabs/conversationCost.js');

const REALTIME_PREFIX = 'agent';
const DEFAULT_CHANNEL = 'ASTERISK';

/** responseFormat of /v1/audio/speech → ElevenLabs output_format (+ what the caller gets back). */
const TTS_FORMATS = {
    mp3: { outputFormat: 'mp3_44100_128', contentType: CONTENT_TYPES.mp3 },
    opus: { outputFormat: 'opus_48000_64', contentType: CONTENT_TYPES.opus },
    pcm: { outputFormat: 'pcm_24000', contentType: CONTENT_TYPES.pcm },
    wav: { outputFormat: 'pcm_24000', contentType: CONTENT_TYPES.wav, wav: 24000 },
    ulaw: { outputFormat: 'ulaw_8000', contentType: 'audio/basic' },
};

const DEFAULT_TTS_MODELS = {
    eleven_flash_v2_5: 'Eleven Flash v2.5 (multilingual, low latency)',
    eleven_multilingual_v2: 'Eleven Multilingual v2',
};

/**
 * ElevenLabsAdapter — ElevenLabs (id "ElevenLabs"): realtime voice with ElevenLabs Agents
 * (Conversational AI) and text-to-speech. No chat: `send()` answers 400.
 *
 *   llmAdapters:
 *     elevenLabs:
 *       agents:                          # one agent per channel (the audio formats of a PBX and of
 *         ASTERISK: agent_xxx            # WhatsApp differ) — or { agentId, price, regions, asrKeywords }
 *         WHATSAPP: { agentId: agent_yyy, asrKeywords: true }
 *                                        # asrKeywords: session.start.transcriptionKeywords (expected names:
 *                                        # debtor, company…) go to the agent as asr.keywords. Only for agents
 *                                        # whose ElevenLabs config allows that override — one that doesn't
 *                                        # refuses the whole conversation (1008), so it is per agent.
 *       price: { audioPerMinute: 0.08 }  # realtime models: ElevenLabs bills minutes of conversation
 *       ttsPrice: { perMillionCharacters: 100 }
 *       ttsModels: [eleven_flash_v2_5, eleven_multilingual_v2]   # speech models published
 *       defaultVoice: <voice id>         # /v1/audio/speech without a voice id
 *       wsUrl: wss://api.elevenlabs.io/v1/convai/conversation
 *       apiUrl: https://api.elevenlabs.io
 *       connectTimeoutMs: 10000  greetingHoldMs: 6000  ttsModel: eleven_flash_v2_5  ttsTimeoutMs: 6000
 *       farewellDeadlineMs: 10000  toolResultTimeoutMs: 20000  audioIdleMs: 700  audioMaxIdleMs: 2000
 *       speechTimeoutMs: 60000
 *       usageIntervalMs: 60000           # a usage (minutes so far) every minute, so budgets apply mid-call
 *
 * The API key is the gateway's for "ElevenLabs" (aiCredentials / Tenant keys), sent in the
 * `xi-api-key` header (never in a query string).
 *
 * Realtime models: `ElevenLabs/agent` (the agent of the session's `channel`, ASTERISK by default)
 * and `ElevenLabs/agent-<channel>` per configured agent. Any other model reaching the adapter (one
 * added at runtime with `type: realtime`) is taken as an ElevenLabs agent id. Speech models: `eleven_flash_v2_5`, `eleven_multilingual_v2`.
 */
module.exports = class ElevenLabsAdapter {

    constructor(config = {}) {
        const agents = {};
        for (const [channel, value] of Object.entries(config.agents ?? {})) {
            const entry = typeof value === 'string' ? { agentId: value } : { ...(value ?? {}) };
            entry.agentId = entry.agentId ?? entry.id;
            if (entry.agentId) agents[channel.toUpperCase()] = entry;
        }
        this._agents = agents;
        this._cfg = {
            wsUrl: config.wsUrl || 'wss://api.elevenlabs.io/v1/convai/conversation',
            apiUrl: String(config.apiUrl || 'https://api.elevenlabs.io').replace(/\/+$/, ''),
            connectTimeoutMs: Number(config.connectTimeoutMs ?? 10000),
            // ElevenLabs starts speaking as soon as the connection opens, before the caller can play
            // audio. Its audio is held until the caller asks for the greeting; at most this long.
            greetingHoldMs: Number(config.greetingHoldMs ?? 6000),
            // Multilingual and fast (the farewell of a call; the agents' own model may be English only).
            ttsModel: config.ttsModel || 'eleven_flash_v2_5',
            ttsTimeoutMs: Number(config.ttsTimeoutMs ?? 6000),
            // The call is let go this long after end_conversation even if no farewell was heard.
            farewellDeadlineMs: Number(config.farewellDeadlineMs ?? 10000),
            // A tool call of the agent whose result never arrives is failed after this long.
            toolResultTimeoutMs: Number(config.toolResultTimeoutMs ?? 20000),
            // A response whose audio stays silent this long (once its text is complete) is over.
            audioIdleMs: Number(config.audioIdleMs ?? 700),
            audioMaxIdleMs: Number(config.audioMaxIdleMs ?? 2000),
            usageIntervalMs: Number(config.usageIntervalMs ?? 60000),
            pcmSampleRate: Number(config.pcmSampleRate ?? 24000),
            // /v1/audio/speech (longer texts than a farewell; the gateway's own timeout also applies).
            speechTimeoutMs: Number(config.speechTimeoutMs ?? 60000),
        };
        this._price = config.price ?? null;
        this._ttsPrice = config.ttsPrice ?? null;
        this._ttsModels = Array.isArray(config.ttsModels) && config.ttsModels.length ? config.ttsModels.map(String) : Object.keys(DEFAULT_TTS_MODELS);
        this._defaultVoice = config.defaultVoice ?? null;
        this._WebSocket = config.WebSocket ?? undefined; // tests
    }

    get id() { return 'ElevenLabs'; }

    get card() {
        const realtime = (id, name, description, entry = {}) => ({
            id, name, type: 'realtime', description,
            ...((entry.price ?? this._price) ? { price: entry.price ?? this._price } : {}),
            ...(entry.regions ? { regions: entry.regions } : {}),
        });
        const models = [];
        if (Object.keys(this._agents).length) {
            models.push(realtime(`${this.id}/${REALTIME_PREFIX}`, 'ElevenLabs agent (by channel)', 'The ElevenLabs agent of the session channel (session.start channel, ASTERISK by default).'));
            for (const [channel, entry] of Object.entries(this._agents)) {
                models.push(realtime(`${this.id}/${REALTIME_PREFIX}-${channel.toLowerCase()}`, `ElevenLabs agent ${channel}`, `ElevenLabs agent "${entry.agentId}" (channel ${channel}).`, entry));
            }
        }
        for (const model of this._ttsModels) {
            models.push({
                id: model, name: DEFAULT_TTS_MODELS[model] ?? model, type: 'speech', description: 'ElevenLabs text-to-speech.',
                ...(this._ttsPrice ? { price: this._ttsPrice } : {}),
            });
        }
        return {
            id: this.id,
            domain: 'general',
            name: 'ElevenLabs',
            description: 'ElevenLabs Agents (realtime voice) and text-to-speech.',
            provider: { organization: 'ElevenLabs', url: 'https://elevenlabs.io' },
            pricing: { type: 'paid', plan: 'subscription' },
            models,
        };
    }

    // eslint-disable-next-line no-unused-vars
    async send(_apiKey, _request) {
        throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'ElevenLabs offers realtime voice and text-to-speech only, not chat');
    }

    /**
     * The agent of a session: an explicit model (`agent-<channel>`, a channel name or an
     * ElevenLabs agent id) first, else the session's channel, else ASTERISK.
     */
    resolveAgent({ model, channel } = {}) {
        const m = String(model ?? '').replace(new RegExp(`^${this.id}/`), '');
        if (m && m !== REALTIME_PREFIX) {
            const key = (m.startsWith(`${REALTIME_PREFIX}-`) ? m.slice(REALTIME_PREFIX.length + 1) : m).toUpperCase();
            if (this._agents[key]) return { channel: key, agentId: this._agents[key].agentId };
            const byId = Object.entries(this._agents).find(([, e]) => e.agentId === m);
            if (byId) return { channel: byId[0], agentId: m };
            if (m.startsWith(`${REALTIME_PREFIX}-`)) {
                throw new GatewayError(400, 'REALTIME_AGENT_NOT_CONFIGURED', `No ElevenLabs agent configured for model "${m}" (llmAdapters.elevenLabs.agents)`);
            }
            // Any other model is an ElevenLabs agent id (e.g. a model added at runtime:
            // PUT /llm/providers/ElevenLabs/models/{agentId} with type realtime).
            return { channel: String(channel || DEFAULT_CHANNEL).toUpperCase(), agentId: m };
        }
        const wanted = String(channel || DEFAULT_CHANNEL).toUpperCase();
        if (this._agents[wanted]) return { channel: wanted, agentId: this._agents[wanted].agentId };
        throw new GatewayError(400, 'REALTIME_AGENT_NOT_CONFIGURED', `No ElevenLabs agent configured for channel '${wanted}' (llmAdapters.elevenLabs.agents)`);
    }

    /** Realtime voice with an ElevenLabs agent (wss …/v1/convai/conversation?agent_id=…). */
    async openRealtime(apiKey, options = {}, { signal } = {}) {
        const { agentId, channel } = this.resolveAgent(options);
        const entry = this._agents[channel] ?? Object.values(this._agents).find(e => e.agentId === agentId) ?? null;
        const config = { ...this._cfg, apiKey, sendAsrKeywords: entry?.asrKeywords === true };
        try {
            return await ElevenLabsRealtimeSession.open({
                url: `${this._cfg.wsUrl}?agent_id=${encodeURIComponent(agentId)}`,
                headers: { 'xi-api-key': apiKey },
                options: { ...options, agentId, channel },
                config, signal,
                ...(this._WebSocket ? { WebSocket: this._WebSocket } : {}),
            });
        } catch (err) {
            if (/Unsupported audio format/.test(err.message)) throw new GatewayError(400, 'REALTIME_AUDIO_FORMAT_UNSUPPORTED', err.message);
            throw err;
        }
    }

    /**
     * The cost ElevenLabs reports for a finished conversation (the gateway only estimates minutes
     * while it runs): { status: REPORTED | PENDING, costUsd, breakdown, detail }.
     */
    async conversationCost(apiKey, conversationId, { fetchImpl } = {}) {
        const conversation = await fetchConversation(conversationId, { apiKey, apiUrl: this._cfg.apiUrl, timeoutMs: this._cfg.costTimeoutMs ?? 8000, ...(fetchImpl ? { fetchImpl } : {}) });
        return interpretConversation(conversation);
    }

    /** Text-to-speech (POST /v1/text-to-speech/{voice_id}?output_format=…). */
    async speak(apiKey, { model, input, voice, responseFormat, speed }, { signal } = {}) {
        const format = responseFormat || 'mp3';
        const target = TTS_FORMATS[format];
        if (!target) throw new GatewayError(400, 'INVALID_LLM_REQUEST', `ElevenLabs speech supports response_format ${Object.keys(TTS_FORMATS).join(', ')}`);
        const voiceId = VOICE_ID_PATTERN.test(String(voice || '')) ? voice : this._defaultVoice;
        if (!voiceId) throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'ElevenLabs needs a voice id (voice) or llmAdapters.elevenLabs.defaultVoice');
        let buffer = await farewellSpeech.synthesize({
            text: input, voiceId, outputFormat: target.outputFormat, modelId: model || this._cfg.ttsModel, speed,
            config: { ...this._cfg, apiKey, ttsTimeoutMs: this._cfg.speechTimeoutMs }, signal,
        });
        if (target.wav) buffer = pcmToWav(buffer, { sampleRate: target.wav });
        return { buffer, contentType: target.contentType, usage: { characters: input.length } };
    }
};
