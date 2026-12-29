// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const OpenAi = require('../openai/OpenAiChatCompletions.js');

/**
 * BeesionLegacy — the contract of Beesion's former `ai-gateway` (v1.4), translated to this
 * gateway's pipeline so its clients can move by changing only the
 * host. DEPRECATED: every response carries `Deprecation: true` and `Sunset: <retireOn>`; new
 * clients use /v1/chat/completions, /v1/audio/transcriptions and /v1/audio/speech.
 *
 *   compatibility:
 *     beesionLegacy:
 *       enabled: true
 *       retireOn: 2027-06-30
 *       defaultProvider: openai
 *       providers:                       # ai-gateway providerId → LLM of this gateway
 *         openai:    { llm: OpenAI,      chat: gpt-4o, stt: whisper-1, tts: tts-1, sttLlm: OpenAiAudio, ttsLlm: OpenAiAudio, voice: nova }
 *                    # voice: TTS voice when the client sends none (ai-gateway used nova for OpenAI;
 *                    # the adapters' own default is alloy)
 *         anthropic: { llm: Claude,      chat: claude-sonnet-4-5 }
 *         gemini:    { llm: Gemini,      chat: gemini-2.5-flash, stt: Gemini/gemini-2.5-flash, tts: gemini-3.8-flash-tts }
 *         azure:     { llm: AzureOpenAI, chat: AzureOpenAI/gpt-4o, stt: AzureOpenAI/whisper, tts: AzureOpenAI/tts }
 *
 * Routes: POST /completions, /audio/transcription, /text/speech, and /v1/chat/completions,
 * /v1/audio/transcriptions, /v1/audio/speech when the query has `providerId` (an OpenAI client
 * never sends it). Same authentication, Secure Data, limits and usage records as the rest.
 *
 * Request mapping (completions):
 *   providerId (query) + model      → the model (model, or the provider's `chat` default)
 *   tools[].{name, description, inputSchema} → tools[].function.{name, description, parameters}
 *   toolChoice, responseFormat ({ type: json_schema, name, schema } or native), maxTokens, temperature
 *   messages: string or blocks text | image_url | input_document { document: { mimeType, dataBase64, filename } }
 *             (→ a `file` block: DocumentExtractionStage turns it into text); tool envelopes
 *             (JSON strings with tool_calls / tool_call_id) are unwrapped
 *   useMemory + sessionId + parentSessionId + options.topK → the `memory` extension (needs
 *             persistence.usecases.conversationMemory); with `internal: true` it reads the memory
 *             but doesn't write to it (store: false)
 *   sessionId / parentSessionId without useMemory → the `session` tag (usage record, cost per session)
 *   internal → the `internal` tag of the usage record (left out of dashboards), honoured only for
 *             callers with security.internalUsageRoles
 *   clientAppKey / X-Client-App, partyId, filters, contextList → ignored: attribution comes from
 *             the authenticated identity, not from what the client declares
 * Response: { response: <text> | <choice with tool_calls>, messageId: null, requestLogId: null, correlationId }
 * Errors:   { code, message, details } with the HTTP status (and Retry-After).
 */
class LegacyError extends Error {
    constructor(status, code, message) {
        super(message);
        this.httpStatus = status;
        this.code = code;
    }
}

const ROLE = new Set(['system', 'user', 'assistant', 'tool', 'developer']);

function unwrapEnvelope(m) {
    if (typeof m.content !== 'string' || !m.content.startsWith('{')) return null;
    let parsed;
    try { parsed = JSON.parse(m.content); } catch { return null; }
    if (m.role === 'assistant' && parsed?.tool_calls) return { role: 'assistant', content: parsed.content ?? null, tool_calls: parsed.tool_calls };
    if (m.role === 'tool' && parsed?.tool_call_id) return { role: 'tool', tool_call_id: parsed.tool_call_id, content: typeof parsed.content === 'string' ? parsed.content : JSON.stringify(parsed.content ?? '') };
    return null;
}

function toBlock(b, i, j) {
    if (b?.type === 'text') return { type: 'text', text: String(b.text ?? '') };
    if (b?.type === 'image_url') return { type: 'image_url', image_url: { url: b.image_url?.url } };
    if (b?.type === 'input_document') {
        const d = b.document ?? {};
        if (!d.dataBase64 || !d.mimeType) throw new LegacyError(400, 'VALIDATION_ERROR', `messages[${i}].content[${j}].document needs mimeType and dataBase64`);
        return { type: 'file', file: { filename: d.filename ?? 'attachment', file_data: `data:${d.mimeType};base64,${d.dataBase64}` } };
    }
    throw new LegacyError(400, 'VALIDATION_ERROR', `messages[${i}].content[${j}].type "${b?.type}" is not supported (text, image_url, input_document)`);
}

function toMessage(m, i) {
    if (!m || !ROLE.has(m.role)) throw new LegacyError(400, 'VALIDATION_ERROR', `messages[${i}].role must be system, developer, user, assistant or tool`);
    // `developer` is OpenAI's newer name for system instructions: system for every provider.
    if (m.role === 'developer') m = { ...m, role: 'system' };
    const envelope = unwrapEnvelope(m);
    if (envelope) return envelope;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) return { role: 'assistant', content: m.content ?? null, tool_calls: m.tool_calls };
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') };
    if (Array.isArray(m.content)) return { role: m.role, content: m.content.map((b, j) => toBlock(b, i, j)) };
    return { role: m.role, content: m.content ?? '' };
}

function toTool(t, i) {
    if (t?.type === 'function' && t.function?.name) return t; // already OpenAI format
    if (!t?.name) throw new LegacyError(400, 'VALIDATION_ERROR', `tools[${i}].name is required`);
    const schema = t.inputSchema ?? t.parameters ?? {};
    // Claude (and strict providers) reject a parameters schema without `type`: an object schema is meant.
    const parameters = schema && typeof schema === 'object' && !schema.type ? { type: 'object', properties: {}, ...schema } : schema;
    return { type: 'function', function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters } };
}

function toResponseFormat(rf) {
    if (!rf) return null;
    if (rf.type === 'json_schema' && rf.schema && !rf.json_schema) {
        return OpenAi.toResponseFormat({ type: 'json_schema', json_schema: { name: rf.name || 'structured_response', schema: rf.schema, strict: rf.strict === true } }, 'responseFormat');
    }
    return OpenAi.toResponseFormat(rf, 'responseFormat');
}

module.exports = {
    LegacyError,

    /** The `compatibility.beesionLegacy` block, validated. @returns {object|null} null = disabled */
    normalize(raw) {
        if (!raw || raw.enabled === false) return null;
        const providers = raw.providers ?? {};
        if (!Object.keys(providers).length) throw new Error('[compatibility.beesionLegacy] providers is required (ai-gateway providerId → { llm, chat, stt, tts })');
        const out = {};
        for (const [id, p] of Object.entries(providers)) {
            if (!p?.llm) throw new Error(`[compatibility.beesionLegacy] providers.${id}.llm is required`);
            out[id.toLowerCase()] = { llm: p.llm, chat: p.chat ?? null, stt: p.stt ?? null, tts: p.tts ?? null, sttLlm: p.sttLlm ?? p.llm, ttsLlm: p.ttsLlm ?? p.llm, voice: p.voice ?? null };
        }
        const defaultProvider = String(raw.defaultProvider ?? Object.keys(out)[0]).toLowerCase();
        if (!out[defaultProvider]) throw new Error(`[compatibility.beesionLegacy] defaultProvider "${defaultProvider}" is not in providers`);
        let sunset = null;
        if (raw.retireOn) {
            const d = new Date(raw.retireOn);
            if (Number.isNaN(d.getTime())) throw new Error('[compatibility.beesionLegacy] retireOn must be a date');
            sunset = d.toUTCString();
        }
        return { providers: out, defaultProvider, sunset, defaultTopK: raw.defaultTopK ?? 20 };
    },

    /** providerId (query) → the provider block. */
    provider(cfg, providerId) {
        const id = String(providerId || cfg.defaultProvider).toLowerCase();
        const p = cfg.providers[id];
        if (!p) throw new LegacyError(400, 'AI_PROVIDER_NOT_FOUND', `AI provider '${id}' is not registered`);
        return { id, ...p };
    },

    /** Legacy completion body → { model, request } for llmCall (model still to resolve). */
    toCompletion(cfg, providerId, body) {
        if (!body || typeof body !== 'object') throw new LegacyError(400, 'VALIDATION_ERROR', 'the body must be a JSON object');
        if (!Array.isArray(body.messages) || !body.messages.length) throw new LegacyError(400, 'VALIDATION_ERROR', 'messages must be a non-empty array');
        const p = module.exports.provider(cfg, providerId);
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : p.chat;
        if (!model) throw new LegacyError(400, 'VALIDATION_ERROR', `model is required (provider '${p.id}' has no default chat model)`);
        const llm = { model };
        if (Number.isInteger(body.maxTokens)) llm.maxTokens = body.maxTokens;
        if (typeof body.temperature === 'number') llm.temperature = body.temperature;
        const request = { llm, messages: body.messages.map(toMessage) };
        if (Array.isArray(body.tools) && body.tools.length) {
            request.tools = body.tools.map(toTool);
            if (body.toolChoice !== undefined && body.toolChoice !== null) request.tool_choice = body.toolChoice;
        }
        let rf;
        try { rf = toResponseFormat(body.responseFormat); } catch (err) { throw new LegacyError(400, 'VALIDATION_ERROR', err.message); }
        if (rf) request.responseFormat = rf;
        if (body.useMemory === true && body.sessionId) {
            request.memory = {
                sessionId: String(body.sessionId),
                ...(body.parentSessionId ? { parentSessionId: String(body.parentSessionId) } : {}),
                topK: Number.isInteger(body.options?.topK) ? body.options.topK : cfg.defaultTopK,
                // internal (an evaluation replaying the conversation): reads the memory, never writes to it
                ...(body.internal === true ? { store: false } : {}),
            };
        } else if (body.sessionId) {
            // Without memory the session still attributes the call (usage record, cost per conversation).
            request.session = { sessionId: String(body.sessionId), ...(body.parentSessionId ? { parentSessionId: String(body.parentSessionId) } : {}) };
        }
        // Honoured only for security.internalUsageRoles (UsageTags): a client can't hide spending by itself.
        if (body.internal === true) request.internal = true;
        return { provider: p, model, request };
    },

    /** Gateway response → legacy completion result. */
    toResult(response, correlationId = null) {
        if (response.toolCalls?.length) {
            return {
                response: {
                    index: 0,
                    message: { role: 'assistant', content: response.message ?? null, tool_calls: OpenAi.toolCalls(response.toolCalls).map(({ index, ...tc }) => tc) },
                    finish_reason: 'tool_calls',
                },
                messageId: null, requestLogId: null, correlationId,
            };
        }
        return { response: response.message ?? '', messageId: null, requestLogId: null, correlationId };
    },

    /** Legacy TTS body → request for llmSpeak (model still to resolve). */
    toSpeech(cfg, providerId, body) {
        if (!body || typeof body.text !== 'string' || !body.text.trim()) throw new LegacyError(400, 'VALIDATION_ERROR', 'text is required');
        const p = module.exports.provider(cfg, providerId);
        const model = body.model || p.tts;
        if (!model) throw new LegacyError(400, 'VALIDATION_ERROR', `model is required (provider '${p.id}' has no default tts model)`);
        const request = { llm: { model }, input: body.text };
        if (body.voice) request.voice = String(body.voice);
        else if (p.voice) request.voice = p.voice;
        if (body.responseFormat) request.responseFormat = String(body.responseFormat);
        return { provider: p, model, request };
    },

    /** Any error → { status, body, headers } in the legacy shape. */
    error(err) {
        const status = Number.isInteger(err?.httpStatus) ? err.httpStatus : (Number.isInteger(err?.status) ? err.status : 500);
        const headers = {};
        const retry = err?.headers?.['Retry-After'];
        if (retry !== undefined) headers['Retry-After'] = String(retry);
        const body = { code: String(err?.code ?? (status >= 500 ? 'INTERNAL_ERROR' : 'ERROR')), message: err?.message ?? 'error' };
        if (err?.details || retry !== undefined) body.details = { ...(err.details ?? {}), ...(retry !== undefined ? { retryAfterSeconds: Number(retry) } : {}) };
        return { status, body, headers };
    },
};
