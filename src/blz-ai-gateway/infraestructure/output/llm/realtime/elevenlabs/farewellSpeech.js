// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * The farewell of a call, spoken by us instead of left to the agent.
 *
 * After the agent calls end_conversation ElevenLabs hands the model a generic
 * "Tool called successfully." and the model keeps talking on its own: it
 * narrates a status line ("La llamada ha finalizado... el cliente rechazó...")
 * instead of saying goodbye. There is no way to tell it what to say, so the
 * farewellMessage the agent wrote is synthesized here with the voice of the
 * agent, and what the agent says afterwards is dropped (see ElevenLabsRealtimeSession).
 *
 * `config` = { apiUrl, apiKey, ttsModel, ttsTimeoutMs } (the adapter's config plus the
 * key the gateway resolved for the call). The key travels in the `xi-api-key` header only.
 */

const { VOICE_ID_PATTERN } = require('./voiceId.js');

const VOICE_CACHE_TTL_MS = 10 * 60 * 1000;
const voiceCache = new Map();

const DEFAULT_FAREWELL = {
    es: 'Muchas gracias por su tiempo. Que tenga un buen día.',
    pt: 'Muito obrigado pelo seu tempo. Tenha um bom dia.',
    en: 'Thank you very much for your time. Have a nice day.',
};

function defaultFarewell(language) {
    return DEFAULT_FAREWELL[language] || DEFAULT_FAREWELL.es;
}

/** The ElevenLabs output format that is already the one the caller plays, when there is one. */
function pickTtsFormat(clientOutput) {
    if (clientOutput.codec === 'ulaw') return 'ulaw_8000';
    const supported = [8000, 16000, 22050, 24000, 44100];
    return supported.includes(clientOutput.rate) ? `pcm_${clientOutput.rate}` : 'pcm_24000';
}

/** fetch with a timeout (and the caller's signal, if any). Rejects on a non-2xx answer, with its status. */
async function request(url, options, timeoutMs, signal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.ok) {
            let detail = '';
            try { detail = (await response.text()).slice(0, 300); } catch { /* ignore */ }
            throw Object.assign(new Error(`ElevenLabs answered ${response.status}${detail ? `: ${detail}` : ''}`), { status: response.status });
        }
        return response;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
    }
}

/**
 * The voice of the call: the one the caller asked for, else the one the agent
 * has configured (read once and kept for a while).
 */
async function resolveVoiceId({ agentId, voice, config }) {
    if (VOICE_ID_PATTERN.test(String(voice || ''))) return voice;
    const cacheKey = `${config.apiUrl}|${agentId}`;
    const cached = voiceCache.get(cacheKey);
    if (cached && Date.now() - cached.at < VOICE_CACHE_TTL_MS) return cached.voiceId;

    const response = await request(`${config.apiUrl}/v1/convai/agents/${encodeURIComponent(agentId)}`, {
        headers: { 'xi-api-key': config.apiKey },
    }, config.ttsTimeoutMs);
    const agent = await response.json();
    const voiceId = agent?.conversation_config?.tts?.voice_id;
    if (!voiceId) throw new Error(`The ElevenLabs agent ${agentId} has no voice configured`);
    voiceCache.set(cacheKey, { voiceId, at: Date.now() });
    return voiceId;
}

/** Text → audio in the given ElevenLabs output format (POST /v1/text-to-speech/{voice}). */
async function synthesize({ text, voiceId, language, outputFormat, modelId, speed, config, signal }) {
    const body = { text, model_id: modelId || config.ttsModel };
    if (language) body.language_code = language;
    if (Number.isFinite(speed)) body.voice_settings = { speed };
    const response = await request(
        `${config.apiUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`,
        {
            method: 'POST',
            headers: { 'xi-api-key': config.apiKey, 'Content-Type': 'application/json', Accept: 'audio/*' },
            body: JSON.stringify(body),
        },
        config.ttsTimeoutMs,
        signal,
    );
    return Buffer.from(await response.arrayBuffer());
}

function clearVoiceCache() {
    voiceCache.clear();
}

module.exports = { defaultFarewell, pickTtsFormat, resolveVoiceId, synthesize, clearVoiceCache, request };
