// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');

/**
 * OpenAiChatCompletions — OpenAI Chat Completions wire format ⇄ the gateway's
 * llmCall() request/response, for the OpenAI-compatible endpoint
 * (POST {prefix}/v1/chat/completions, see AiGatewayHttpAdapter).
 *
 * Messages and tools are already OpenAI-shaped inside the gateway, so the
 * request mapping is mostly renaming sampling parameters into `llm`. The LLM
 * comes from `model` (required): the endpoint resolves it with
 * AiGateway.llmResolveModel() and fills in `llm.id`. Parameters the gateway
 * can't honour are rejected (400), not silently dropped — a client asking for
 * n=3 or JSON mode must not get something else back.
 *
 * Pure functions, no I/O.
 */

const ROLE_ALIASES = { developer: 'system' };
const FINISH_REASON = { end_turn: 'stop', tool_use: 'tool_calls', input_required: 'stop', max_tokens: 'length', content_filter: 'content_filter' };

class OpenAiRequestError extends Error {
    constructor(message, param = null, code = null) {
        super(message);
        this.name = 'OpenAiRequestError';
        this.httpStatus = 400;
        this.param = param;
        this.code = code;
    }
}

/** Text of an OpenAI content value (string or array of parts) — for roles the gateway takes as plain text. */
function textOf(content) {
    if (!Array.isArray(content)) return content;
    return content.filter(p => p?.type === 'text').map(p => p.text).join('\n');
}

function toMessage(m, i) {
    if (!m || typeof m !== 'object' || !m.role) throw new OpenAiRequestError(`messages[${i}] must be an object with a role`, `messages[${i}]`);
    const role = ROLE_ALIASES[m.role] ?? m.role;
    if (role === 'system') return { role, content: textOf(m.content) ?? '' };
    if (role === 'assistant') {
        const out = { role, content: textOf(m.content) ?? null };
        if (m.tool_calls?.length) out.tool_calls = m.tool_calls;
        return out;
    }
    if (role === 'user') return { role, content: m.content ?? '' };
    if (role === 'tool') return { role, tool_call_id: m.tool_call_id, content: m.content ?? '' };
    throw new OpenAiRequestError(`messages[${i}].role "${m.role}" is not supported`, `messages[${i}].role`);
}

function toToolChoice(tc) {
    if (tc === undefined || tc === null) return undefined;
    if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
    if (typeof tc === 'object' && tc.type === 'function' && tc.function?.name) return { type: 'function', function: { name: tc.function.name } };
    throw new OpenAiRequestError(`tool_choice ${JSON.stringify(tc)} is not supported (use "auto", "none", "required" or { type: "function", function: { name } })`, 'tool_choice', 'unsupported_parameter');
}

module.exports = {

    OpenAiRequestError,

    /**
     * @param {object} body - OpenAI Chat Completions request body.
     * @returns {{ request: object, stream: boolean, includeUsage: boolean, model: string }}
     *   request.llm carries `model` as sent by the client and no `id` yet: the
     *   caller sets both from AiGateway.llmResolveModel() before llmCall()/llmStream().
     * @throws {OpenAiRequestError} 400 on a malformed or unsupported request.
     */
    toLlmRequest(body) {
        if (!body || typeof body !== 'object') throw new OpenAiRequestError('Request body must be a JSON object');
        // With a managed prompt (gateway extension `prompt`), the caller's messages may be empty.
        if (!Array.isArray(body.messages) || (!body.messages.length && !body.prompt)) throw new OpenAiRequestError('messages must be a non-empty array', 'messages');
        if (typeof body.model !== 'string' || !body.model) throw new OpenAiRequestError('model is required', 'model');
        if (body.n !== undefined && body.n !== 1) throw new OpenAiRequestError('Only n=1 is supported', 'n', 'unsupported_parameter');
        const responseFormat = module.exports.toResponseFormat(body.response_format, 'response_format');

        const llm = { model: body.model };
        const maxTokens = body.max_completion_tokens ?? body.max_tokens;
        if (maxTokens !== undefined && maxTokens !== null) llm.maxTokens = maxTokens;
        if (body.temperature !== undefined && body.temperature !== null) llm.temperature = body.temperature;
        if (body.top_p !== undefined && body.top_p !== null) llm.topP = body.top_p;
        if (body.presence_penalty !== undefined && body.presence_penalty !== null) llm.presencePenalty = body.presence_penalty;
        if (body.frequency_penalty !== undefined && body.frequency_penalty !== null) llm.frequencyPenalty = body.frequency_penalty;
        if (body.stop !== undefined && body.stop !== null) llm.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
        if (body.reasoning_effort !== undefined && body.reasoning_effort !== null) {
            if (!['minimal', 'low', 'medium', 'high'].includes(body.reasoning_effort)) throw new OpenAiRequestError('reasoning_effort must be minimal, low, medium or high', 'reasoning_effort');
            llm.reasoningEffort = body.reasoning_effort;
        }

        const request = { llm, messages: body.messages.map(toMessage) };
        if (body.prompt) request.prompt = body.prompt; // { name, label | version, variables } — PromptService
        if (responseFormat) request.responseFormat = responseFormat;
        // OpenAI prompt caching: honoured by OpenAI models, ignored by the rest (ModelDefaultsStage namespaces the key).
        if (body.prompt_cache_key !== undefined || body.prompt_cache_retention !== undefined) {
            if (body.prompt_cache_key !== undefined && (typeof body.prompt_cache_key !== 'string' || !body.prompt_cache_key)) throw new OpenAiRequestError('prompt_cache_key must be a non-empty string', 'prompt_cache_key');
            if (body.prompt_cache_retention !== undefined && !['in_memory', '24h'].includes(body.prompt_cache_retention)) throw new OpenAiRequestError('prompt_cache_retention must be in_memory or 24h', 'prompt_cache_retention');
            request.promptCache = { ...(body.prompt_cache_key ? { key: body.prompt_cache_key } : {}), ...(body.prompt_cache_retention ? { retention: body.prompt_cache_retention } : {}) };
        }
        if (Array.isArray(body.tools) && body.tools.length) request.tools = body.tools;
        const toolChoice = toToolChoice(body.tool_choice);
        if (toolChoice !== undefined && request.tools) request.tool_choice = toolChoice;

        return {
            request,
            stream: body.stream === true,
            includeUsage: body.stream_options?.include_usage === true,
            model: body.model,
        };
    },

    /**
     * OpenAI response_format → the gateway's request.responseFormat (structured outputs):
     * { type: 'json_schema', json_schema: { name, schema, strict?, description? } } | { type: 'json_object' };
     * text (or nothing) → undefined. Adapters translate it (Claude: a forced tool; Gemini: responseSchema).
     */
    toResponseFormat(rf, param) {
        if (rf === undefined || rf === null || rf.type === 'text') return undefined;
        if (rf.type === 'json_object') return { type: 'json_object' };
        if (rf.type === 'json_schema') {
            const js = rf.json_schema;
            if (!js || typeof js.name !== 'string' || !js.name || typeof js.schema !== 'object' || js.schema === null) {
                throw new OpenAiRequestError(`${param}.json_schema needs a name and a schema object`, param, 'invalid_value');
            }
            const out = { name: js.name, schema: js.schema };
            if (js.strict !== undefined) out.strict = js.strict;
            if (js.description) out.description = js.description;
            return { type: 'json_schema', json_schema: out };
        }
        throw new OpenAiRequestError(`${param} type "${rf.type}" is not supported`, param, 'unsupported_parameter');
    },

    /** One entry of GET /v1/models: owned_by is the LLM (adapter) id. */
    model(id, adapterId) {
        return { id, object: 'model', created: 0, owned_by: adapterId };
    },

    /** @returns {{ id: string, created: number, model: string }} Identity shared by a completion and all its chunks. */
    context(model) {
        return { id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '')}`, created: Math.floor(Date.now() / 1000), model };
    },

    /** @param {object} usage - Gateway usage ({ inputTokens, outputTokens, cacheReadTokens, ... }). */
    usage(usage = {}) {
        const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        const completion = usage.outputTokens ?? 0;
        return {
            prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
            prompt_tokens_details: { cached_tokens: usage.cacheReadTokens ?? 0 },
            completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
        };
    },

    /**
     * A streamed piece of a tool call → chunk `delta.tool_calls[]` entry: `id`,
     * `type` and `function.name` only on its first piece, as OpenAI sends them.
     * @param {{ index: number, id?: string, name?: string, arguments: string }} delta
     */
    toolCallDelta(delta) {
        const out = { index: delta.index };
        if (delta.id) { out.id = delta.id; out.type = 'function'; }
        out.function = { arguments: delta.arguments ?? '' };
        if (delta.name) out.function.name = delta.name;
        return out;
    },

    /** @param {object[]} toolCalls - Gateway tool calls ({ id, name, input }). */
    toolCalls(toolCalls = []) {
        return toolCalls.map((tc, index) => ({ index, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) } }));
    },

    finishReason(stopReason) {
        return FINISH_REASON[stopReason] ?? 'stop';
    },

    /** Non-streamed reply: llmCall() response → chat.completion object. */
    completion(response, ctx) {
        const message = { role: 'assistant', content: response.message ?? null };
        if (response.toolCalls?.length) message.tool_calls = module.exports.toolCalls(response.toolCalls).map(({ index, ...tc }) => tc);
        return {
            id: ctx.id,
            object: 'chat.completion',
            created: ctx.created,
            model: ctx.model,
            choices: [{ index: 0, message, logprobs: null, finish_reason: module.exports.finishReason(response.stopReason) }],
            usage: module.exports.usage(response.usage),
        };
    },

    /**
     * `gateway` extension of a non-streamed completion asked with ?debug=true: what the OpenAI
     * format drops (gateway usage with cache tokens, stop reason, latency, cost, the caller's and the API key's
     * accumulated cost) and the Secure Data debug view.
     */
    debug(response) {
        return {
            stopReason: response.stopReason ?? null,
            usage: response.usage ?? null,
            latency: response.latency ?? null,
            cost: response.cost ?? null,
            accumulated: response.accumulated ?? null,
            secureDataDebug: response.secureDataDebug ?? null,
        };
    },

    /** One chat.completion.chunk (streamed reply). `usage` only on the trailing usage chunk. */
    chunk(ctx, delta, finishReason = null, usage = undefined) {
        const chunk = {
            id: ctx.id,
            object: 'chat.completion.chunk',
            created: ctx.created,
            model: ctx.model,
            choices: delta === null ? [] : [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
        };
        if (usage !== undefined) chunk.usage = usage;
        return chunk;
    },

    /**
     * Any error → OpenAI error object + HTTP status. Errors carrying httpStatus
     * (Secure Data, request validation) keep it and their code; the rest use the
     * same message-based mapping as AiGatewayHttpAdapter._handle.
     * `headers` carries the error's own response headers (e.g. Retry-After on a
     * 429/503), so OpenAI SDKs back off by themselves.
     * @returns {{ status: number, body: { error: { message, type, param, code } }, headers: object }}
     */
    error(err) {
        const msg = err?.message ?? String(err);
        const status = err?.httpStatus
            ?? (/401|Unauthorized/.test(msg) ? 401
                : /not registered|not found/.test(msg) ? 404
                    : /Rate Limit Exceeded|429/.test(msg) ? 429
                        : /Provider Unavailable/.test(msg) ? 503
                            : /Invalid request/.test(msg) ? 400
                                : 500);
        const type = status === 400 ? 'invalid_request_error'
            : status === 401 ? 'authentication_error'
                : status === 403 ? 'permission_error'
                    : status === 404 ? 'not_found_error'
                        : status === 429 ? 'rate_limit_error'
                            : 'api_error';
        const headers = err?.httpStatus && err?.headers && typeof err.headers === 'object' && typeof err.headers.get !== 'function' ? { ...err.headers } : {};
        return { status, body: { error: { message: msg, type, param: err?.param ?? null, code: err?.code ?? null } }, headers };
    },
};
