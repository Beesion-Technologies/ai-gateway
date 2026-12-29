// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const OpenAi = require('../openai/OpenAiChatCompletions.js');

/**
 * AnthropicMessages — Anthropic Messages API wire format ⇄ the gateway's
 * llmCall()/llmStream() request/response (POST {prefix}/v1/messages and
 * /v1/messages/count_tokens, see AiGatewayHttpAdapter). Any Anthropic client
 * (the official SDKs, tools built on them) works by changing its base URL to
 * the gateway — and, since the LLM comes from `model`, it can reach any LLM
 * of the gateway, not only Claude.
 *
 * Inside the gateway messages are OpenAI-shaped, so this maps:
 *   system (string | text blocks)          → { role: 'system' }
 *   user text / image / document blocks    → user content parts (text, image_url, file)
 *   user tool_result blocks                → { role: 'tool', tool_call_id } (before the user's other parts)
 *   assistant text + tool_use blocks       → { role: 'assistant', content, tool_calls }
 *   tools [{ name, description, input_schema }] → function tools
 *   tool_choice auto | any | tool | none   → 'auto' | 'required' | { function } | 'none'
 * Dropped on purpose: assistant thinking blocks from earlier turns (the gateway
 * doesn't ask for thinking), `cache_control` hints (ClaudeAdapter sets its own
 * breakpoints) and `metadata.user_id` (identity comes from the gateway key).
 * Anything else the gateway can't honour → 400 invalid_request_error, never
 * silently ignored (top_k, thinking, server tools, disable_parallel_tool_use…).
 *
 * Pure functions, no I/O.
 */

const KNOWN = new Set(['model', 'messages', 'max_tokens', 'system', 'stop_sequences', 'stream', 'temperature', 'top_p', 'tools', 'tool_choice', 'metadata', 'prompt', 'memory', 'session', 'internal']);
const COUNT_KNOWN = new Set(['model', 'messages', 'system', 'tools', 'tool_choice']);
const STOP_REASON = { end_turn: 'end_turn', tool_use: 'tool_use', input_required: 'end_turn', max_tokens: 'max_tokens', stop_sequence: 'stop_sequence', content_filter: 'refusal' };

class AnthropicRequestError extends Error {
    constructor(message, code = 'invalid_request') {
        super(message);
        this.name = 'AnthropicRequestError';
        this.httpStatus = 400;
        this.code = code;
    }
}

const bad = (message, code) => new AnthropicRequestError(message, code);

function textOfBlocks(value, where) {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) throw bad(`${where} must be a string or an array of text blocks`);
    return value.map((b, i) => {
        if (b?.type !== 'text' || typeof b.text !== 'string') throw bad(`${where}[${i}]: only text blocks are supported here`, 'unsupported_content');
        return b.text;
    }).join('\n');
}

function toolResult(block, where) {
    if (typeof block.tool_use_id !== 'string') throw bad(`${where}.tool_use_id is required`);
    let content = block.content === undefined ? '' : textOfBlocks(block.content, `${where}.content`);
    // OpenAI-shaped tool messages have no error flag: the model still sees it.
    if (block.is_error === true) content = `[tool error] ${content}`;
    return { role: 'tool', tool_call_id: block.tool_use_id, content };
}

function userPart(block, where) {
    if (block.type === 'text') return { type: 'text', text: block.text };
    if (block.type === 'image') {
        const s = block.source ?? {};
        if (s.type === 'base64') return { type: 'image_url', image_url: { url: `data:${s.media_type};base64,${s.data}` } };
        if (s.type === 'url') return { type: 'image_url', image_url: { url: s.url } };
        throw bad(`${where}: image source "${s.type}" is not supported (base64 or url)`, 'unsupported_content');
    }
    if (block.type === 'document') {
        const s = block.source ?? {};
        if (s.type === 'base64') return { type: 'file', file: { filename: block.title ?? 'document', file_data: `data:${s.media_type};base64,${s.data}` } };
        if (s.type === 'text') return { type: 'text', text: s.data };
        throw bad(`${where}: document source "${s.type}" is not supported (base64 or text)`, 'unsupported_content');
    }
    throw bad(`${where}: content block "${block.type}" is not supported`, 'unsupported_content');
}

function toMessages(m, i) {
    const where = `messages.${i}`;
    if (!m || typeof m !== 'object') throw bad(`${where} must be an object`);
    if (m.role !== 'user' && m.role !== 'assistant') throw bad(`${where}.role must be "user" or "assistant"`);
    if (typeof m.content === 'string') return [{ role: m.role, content: m.content }];
    if (!Array.isArray(m.content)) throw bad(`${where}.content must be a string or an array of blocks`);

    if (m.role === 'assistant') {
        const text = [];
        const toolCalls = [];
        m.content.forEach((b, j) => {
            if (b?.type === 'text') text.push(b.text);
            else if (b?.type === 'tool_use') toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
            else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') { /* the gateway doesn't ask for thinking: dropped */ }
            else throw bad(`${where}.content.${j}: content block "${b?.type}" is not supported in assistant messages`, 'unsupported_content');
        });
        const out = { role: 'assistant', content: text.length ? text.join('') : null };
        if (toolCalls.length) out.tool_calls = toolCalls;
        return [out];
    }

    const tools = [];
    const parts = [];
    m.content.forEach((b, j) => {
        if (!b || typeof b !== 'object') throw bad(`${where}.content.${j} must be an object`);
        if (b.type === 'tool_result') tools.push(toolResult(b, `${where}.content.${j}`));
        else parts.push(userPart(b, `${where}.content.${j}`));
    });
    const out = [...tools];
    if (parts.length) {
        // Text-only content as a plain string: what every adapter and Secure Data handle best.
        const content = parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n') : parts;
        out.push({ role: 'user', content });
    }
    return out;
}

function toTools(tools) {
    return tools.map((t, i) => {
        if (t?.type && t.type !== 'custom') throw bad(`tools.${i}: server tool "${t.type}" is not supported by this gateway`, 'unsupported_tool');
        if (typeof t?.name !== 'string' || !t.name) throw bad(`tools.${i}.name is required`);
        return { type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.input_schema ?? { type: 'object', properties: {} } } };
    });
}

function toToolChoice(tc) {
    if (tc === undefined || tc === null) return undefined;
    if (tc.disable_parallel_tool_use === true) throw bad('tool_choice.disable_parallel_tool_use is not supported by this gateway', 'unsupported_parameter');
    if (tc.type === 'auto') return 'auto';
    if (tc.type === 'any') return 'required';
    if (tc.type === 'none') return 'none';
    if (tc.type === 'tool' && tc.name) return { type: 'function', function: { name: tc.name } };
    throw bad(`tool_choice ${JSON.stringify(tc)} is not supported`, 'unsupported_parameter');
}

/** messages + system + tools → the gateway's request (no `llm` yet). */
function toConversation(body, known) {
    if (!body || typeof body !== 'object') throw bad('Request body must be a JSON object');
    for (const key of Object.keys(body)) {
        if (!known.has(key)) throw bad(`${key}: this parameter is not supported by this gateway`, 'unsupported_parameter');
    }
    if (typeof body.model !== 'string' || !body.model) throw bad('model: Field required');
    if (!Array.isArray(body.messages) || (!body.messages.length && !body.prompt)) throw bad('messages: must be a non-empty array');

    const messages = [];
    if (body.system !== undefined) messages.push({ role: 'system', content: textOfBlocks(body.system, 'system') });
    body.messages.forEach((m, i) => messages.push(...toMessages(m, i)));
    const request = { messages };
    if (body.prompt) request.prompt = body.prompt; // gateway extension — PromptService
    if (Array.isArray(body.tools) && body.tools.length) request.tools = toTools(body.tools);
    const toolChoice = toToolChoice(body.tool_choice);
    if (toolChoice !== undefined && request.tools) request.tool_choice = toolChoice;
    return request;
}

module.exports = {

    AnthropicRequestError,

    /**
     * @param {object} body - Anthropic Messages request body.
     * @returns {{ request: object, stream: boolean, model: string }} request.llm carries the
     *   model as sent and no `id` yet: the caller resolves both (AiGateway.llmResolveModel).
     * @throws {AnthropicRequestError} 400 on a malformed or unsupported request.
     */
    toLlmRequest(body) {
        const request = toConversation(body, KNOWN);
        if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) throw bad('max_tokens: Field required (a positive integer)');
        const llm = { model: body.model, maxTokens: body.max_tokens };
        if (body.temperature !== undefined) llm.temperature = body.temperature;
        if (body.top_p !== undefined) llm.topP = body.top_p;
        if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) llm.stopSequences = body.stop_sequences;
        return { request: { llm, ...request }, stream: body.stream === true, model: body.model };
    },

    /**
     * POST /v1/messages/count_tokens — a local estimate (same ~4 characters per
     * token TokenEstimate uses for quotas), for every LLM alike: the gateway
     * doesn't spend a provider call (or a key) on counting.
     * @returns {{ model: string, inputTokens: number }}
     */
    countTokens(body) {
        const request = toConversation(body, COUNT_KNOWN);
        const chars = JSON.stringify(request.messages).length + (request.tools ? JSON.stringify(request.tools).length : 0);
        return { model: body.model, inputTokens: Math.ceil(chars / 4) };
    },

    /** Identity shared by a message and all its stream events. */
    context(model) {
        return { id: `msg_${crypto.randomUUID().replace(/-/g, '')}`, model };
    },

    usage(usage = {}) {
        return {
            input_tokens: usage.inputTokens ?? 0,
            output_tokens: usage.outputTokens ?? 0,
            cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
            cache_read_input_tokens: usage.cacheReadTokens ?? 0,
        };
    },

    stopReason(stopReason) {
        return STOP_REASON[stopReason] ?? 'end_turn';
    },

    /** Gateway content → Anthropic content blocks (text first, then tool_use). */
    content(response) {
        const blocks = [];
        if (response.message) blocks.push({ type: 'text', text: response.message });
        for (const tc of response.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input ?? {} });
        return blocks;
    },

    /** Non-streamed reply: llmCall() response → message object. */
    message(response, ctx) {
        return {
            id: ctx.id,
            type: 'message',
            role: 'assistant',
            model: ctx.model,
            content: module.exports.content(response),
            stop_reason: module.exports.stopReason(response.stopReason),
            stop_sequence: null,
            usage: module.exports.usage(response.usage),
        };
    },

    /**
     * Stream event writer: turns the gateway's { text } / { tool_call_delta } /
     * { done } events into Anthropic SSE events. Blocks are sequential: a text
     * block opens on the first text delta, a tool_use block on the first delta of
     * a tool call (its `input_json_delta`s follow as they arrive), and opening one
     * closes the previous. Tool calls that were not streamed (Secure Data on, a
     * buffered or cached reply, an adapter without deltas) each become a tool_use
     * block with one input_json_delta carrying the whole input, at `done`.
     * @param {(event: string, data: object) => void} send
     */
    streamWriter(ctx, send) {
        let index = -1;
        let open = null; // null | 'text' | tool index (number)
        const streamed = new Set(); // tool indexes whose block was opened by deltas
        const close = () => {
            if (open !== null) send('content_block_stop', { type: 'content_block_stop', index });
            open = null;
        };
        return {
            start() {
                send('message_start', { type: 'message_start', message: { id: ctx.id, type: 'message', role: 'assistant', model: ctx.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
            },
            text(text) {
                if (open !== 'text') {
                    close();
                    index += 1;
                    open = 'text';
                    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
                }
                send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
            },
            toolCallDelta(delta) {
                if (open !== delta.index) {
                    // A call's later pieces after its block was closed can't be reopened: `done` has it whole.
                    if (streamed.has(delta.index)) return;
                    close();
                    index += 1;
                    open = delta.index;
                    streamed.add(delta.index);
                    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: delta.id, name: delta.name, input: {} } });
                }
                if (delta.arguments) send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: delta.arguments } });
            },
            done(response) {
                close();
                (response.toolCalls ?? []).forEach((tc, i) => {
                    if (streamed.has(i)) return;
                    index += 1;
                    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} } });
                    send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.input ?? {}) } });
                    send('content_block_stop', { type: 'content_block_stop', index });
                });
                send('message_delta', { type: 'message_delta', delta: { stop_reason: module.exports.stopReason(response.stopReason), stop_sequence: null }, usage: module.exports.usage(response.usage) });
                send('message_stop', { type: 'message_stop' });
            },
        };
    },

    /**
     * Any error → Anthropic error object + HTTP status. The status comes from the
     * same mapping as the OpenAI endpoint (httpStatus of a GatewayError, Secure Data,
     * request validation…); `code` is a gateway extension, Retry-After survives.
     * @returns {{ status: number, body: { type: 'error', error: { type, message, code? } }, headers: object }}
     */
    error(err) {
        const { status, body, headers } = OpenAi.error(err);
        const type = status === 400 ? 'invalid_request_error'
            : status === 401 ? 'authentication_error'
                : status === 402 ? 'billing_error'
                    : status === 403 ? 'permission_error'
                        : status === 404 ? 'not_found_error'
                            : status === 413 ? 'request_too_large'
                                : status === 429 ? 'rate_limit_error'
                                    : status === 503 || status === 529 ? 'overloaded_error'
                                        : status === 504 ? 'timeout_error'
                                            : 'api_error';
        const error = { type, message: body.error.message };
        if (body.error.code) error.code = body.error.code;
        return { status, body: { type: 'error', error }, headers };
    },
};
