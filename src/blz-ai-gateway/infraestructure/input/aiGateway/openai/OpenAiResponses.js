// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const { OpenAiRequestError, toResponseFormat } = require('./OpenAiChatCompletions.js');

/**
 * OpenAiResponses — OpenAI Responses API wire format ⇄ llmCall()/llmStream()
 * (POST {prefix}/v1/responses). Stateless: the gateway stores no response, so
 * `previous_response_id` and `store: true` → 400 (send the whole conversation
 * in `input`, as with `store: false`). Pure functions, no I/O.
 *
 *   instructions                         → system message
 *   input: string                        → one user message
 *   input items:
 *     { role, content }                  → message (input_text, input_image, output_text parts)
 *     { type: 'function_call', call_id, name, arguments } → assistant tool_calls
 *     { type: 'function_call_output', call_id, output }    → tool message
 *   tools [{ type: 'function', name, description, parameters, strict? }] → function tools
 *   tool_choice auto | none | required | { type: 'function', name }
 *   max_output_tokens, temperature, top_p
 *   text.format text | json_object | json_schema { name, schema, strict? } → structured outputs
 * Not supported (400, never silently dropped): built-in tools (web_search,
 * file_search…), reasoning, parallel_tool_calls: false, include, background.
 * `metadata`, `user`, `truncation: disabled` and `store: false` are accepted (nothing is stored).
 */
const KNOWN = new Set(['model', 'input', 'instructions', 'max_output_tokens', 'temperature', 'top_p', 'tools', 'tool_choice',
    'stream', 'store', 'previous_response_id', 'text', 'metadata', 'user', 'parallel_tool_calls', 'truncation', 'prompt', 'memory', 'session', 'internal']);
const ROLE_ALIASES = { developer: 'system' };

const bad = (message, param = null, code = 'invalid_value') => new OpenAiRequestError(message, param, code);
const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;

function contentOf(content, role, where) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) throw bad(`${where}.content must be a string or a list of parts`, `${where}.content`);
    const parts = content.map((p, i) => {
        if (p?.type === 'input_text' || p?.type === 'output_text' || p?.type === 'text') return { type: 'text', text: p.text ?? '' };
        if (p?.type === 'input_image' && role === 'user') {
            const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
            if (!url) throw bad(`${where}.content[${i}]: input_image needs an image_url (file_id is not supported)`, `${where}.content`, 'unsupported_content');
            return { type: 'image_url', image_url: { url } };
        }
        throw bad(`${where}.content[${i}]: part type "${p?.type}" is not supported`, `${where}.content`, 'unsupported_content');
    });
    // Text-only content as a plain string: what every adapter and Secure Data handle best.
    return parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n') : parts;
}

function toMessages(input) {
    if (typeof input === 'string') return [{ role: 'user', content: input }];
    if (!Array.isArray(input) || !input.length) throw bad('input must be a string or a non-empty list of items', 'input');
    const messages = [];
    input.forEach((item, i) => {
        const where = `input[${i}]`;
        if (!item || typeof item !== 'object') throw bad(`${where} must be an object`, where);
        if (item.type === 'function_call') {
            const call = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '{}' } };
            const last = messages[messages.length - 1];
            // Consecutive calls of one turn go in one assistant message (parallel tool calls).
            if (last?.role === 'assistant' && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
            else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
            return;
        }
        if (item.type === 'function_call_output') {
            const output = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
            messages.push({ role: 'tool', tool_call_id: item.call_id, content: output });
            return;
        }
        if (item.type !== undefined && item.type !== 'message') throw bad(`${where}: item type "${item.type}" is not supported`, where, 'unsupported_content');
        const role = ROLE_ALIASES[item.role] ?? item.role;
        if (!['user', 'assistant', 'system'].includes(role)) throw bad(`${where}.role "${item.role}" is not supported`, `${where}.role`);
        const content = contentOf(item.content, role, where);
        messages.push({ role, content: role === 'user' ? content : (typeof content === 'string' ? content : '') });
    });
    return messages;
}

function toTools(tools) {
    return tools.map((t, i) => {
        if (t?.type !== 'function') throw bad(`tools[${i}]: built-in tool "${t?.type}" is not supported by this gateway`, 'tools', 'unsupported_tool');
        if (typeof t.name !== 'string' || !t.name) throw bad(`tools[${i}].name is required`, 'tools');
        const fn = { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } };
        if (t.strict !== undefined) fn.strict = t.strict;
        return { type: 'function', function: fn };
    });
}

function toToolChoice(tc) {
    if (tc === undefined || tc === null) return undefined;
    if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
    if (tc?.type === 'function' && tc.name) return { type: 'function', function: { name: tc.name } };
    throw bad(`tool_choice ${JSON.stringify(tc)} is not supported`, 'tool_choice', 'unsupported_parameter');
}

function usage(u = {}) {
    const cached = u.cacheReadTokens ?? 0;
    const input = (u.inputTokens ?? 0) + cached + (u.cacheWriteTokens ?? 0);
    const output = u.outputTokens ?? 0;
    return {
        input_tokens: input,
        input_tokens_details: { cached_tokens: cached },
        output_tokens: output,
        output_tokens_details: { reasoning_tokens: u.reasoningTokens ?? 0 },
        total_tokens: input + output,
    };
}

module.exports = {

    /**
     * @returns {{ request: object, stream: boolean, model: string, echo: object }} `echo` = the
     *   request fields a response object repeats (instructions, tools, sampling…).
     */
    toLlmRequest(body) {
        if (!body || typeof body !== 'object') throw bad('The request body must be a JSON object.', null, 'invalid_request');
        for (const key of Object.keys(body)) {
            if (!KNOWN.has(key)) throw bad(`Unsupported parameter: '${key}' is not supported by this gateway.`, key, 'unsupported_parameter');
        }
        if (typeof body.model !== 'string' || !body.model) throw bad('Missing required parameter: model.', 'model', 'missing_required_parameter');
        if (body.previous_response_id) throw bad('previous_response_id is not supported: this gateway stores no responses — send the whole conversation in input', 'previous_response_id', 'unsupported_parameter');
        if (body.store === true) throw bad('store: true is not supported: this gateway stores no responses (use store: false)', 'store', 'unsupported_parameter');
        if (body.parallel_tool_calls === false) throw bad('parallel_tool_calls: false is not supported by this gateway', 'parallel_tool_calls', 'unsupported_parameter');
        if (body.truncation !== undefined && body.truncation !== 'disabled') throw bad('only truncation: "disabled" is supported', 'truncation', 'unsupported_parameter');
        // Responses' json_schema format is flat ({ type, name, schema, strict }); chat completions nest it.
        const format = body.text?.format;
        const responseFormat = format?.type === 'json_schema'
            ? toResponseFormat({ type: 'json_schema', json_schema: { name: format.name, schema: format.schema, strict: format.strict, description: format.description } }, 'text.format')
            : toResponseFormat(format, 'text.format');

        const messages = [];
        if (typeof body.instructions === 'string' && body.instructions) messages.push({ role: 'system', content: body.instructions });
        if (body.input !== undefined || !body.prompt) messages.push(...toMessages(body.input));
        const llm = { model: body.model };
        if (Number.isInteger(body.max_output_tokens)) llm.maxTokens = body.max_output_tokens;
        if (typeof body.temperature === 'number') llm.temperature = body.temperature;
        if (typeof body.top_p === 'number') llm.topP = body.top_p;
        const request = { llm, messages };
        if (body.prompt) request.prompt = body.prompt; // gateway extension — PromptService
        if (responseFormat) request.responseFormat = responseFormat;
        if (Array.isArray(body.tools) && body.tools.length) request.tools = toTools(body.tools);
        const toolChoice = toToolChoice(body.tool_choice);
        if (toolChoice !== undefined && request.tools) request.tool_choice = toolChoice;

        const echo = {
            instructions: body.instructions ?? null,
            max_output_tokens: body.max_output_tokens ?? null,
            temperature: body.temperature ?? null,
            top_p: body.top_p ?? null,
            tools: body.tools ?? [],
            tool_choice: body.tool_choice ?? 'auto',
            metadata: body.metadata ?? {},
            text: { format: format ?? { type: 'text' } },
        };
        return { request, stream: body.stream === true, model: body.model, echo };
    },

    context(model, echo) {
        return { id: newId('resp'), messageId: newId('msg'), createdAt: Math.floor(Date.now() / 1000), model, echo };
    },

    /** The output items of a finished reply: the message (if any text), then one function_call per tool call. */
    output(response, ctx) {
        const items = [];
        if (response.message) {
            items.push({ type: 'message', id: ctx.messageId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: response.message, annotations: [] }] });
        }
        for (const tc of response.toolCalls ?? []) {
            items.push({ type: 'function_call', id: `fc_${tc.id}`, call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.input ?? {}), status: 'completed' });
        }
        return items;
    },

    /** Response object. `status` in_progress (stream start, no output yet) or completed. */
    response(ctx, { status = 'completed', output = [], usage: u = null, error = null, stopReason = null } = {}) {
        // A reply cut by max_tokens or a content filter is `incomplete`, with the reason (as OpenAI does).
        const incomplete = status === 'completed' && (stopReason === 'max_tokens' || stopReason === 'content_filter')
            ? { reason: stopReason === 'max_tokens' ? 'max_output_tokens' : 'content_filter' } : null;
        return {
            id: ctx.id,
            object: 'response',
            created_at: ctx.createdAt,
            status: incomplete ? 'incomplete' : status,
            error,
            incomplete_details: incomplete,
            model: ctx.model,
            output,
            parallel_tool_calls: true,
            store: false,
            truncation: 'disabled',
            usage: u ? usage(u) : null,
            ...ctx.echo,
        };
    },

    /**
     * Stream event writer: text deltas open the message item on the first delta;
     * a tool call's first `tool_call_delta` opens its function_call item and its
     * argument pieces follow as `function_call_arguments.delta`. Tool calls that
     * were not streamed (Secure Data on, a buffered or cached reply, an adapter
     * without deltas) each become, at `done`, a function_call item with one
     * arguments delta. Every event carries a sequence_number.
     * @param {(event: string, data: object) => void} send
     */
    streamWriter(ctx, send) {
        let seq = 0;
        let outputIndex = -1;
        let text = null; // accumulated text of the open message item
        let textIndex = -1;
        const calls = new Map(); // tool index → { outputIndex, args, open, item } of streamed function calls
        const finishCall = (call, args) => {
            call.open = false;
            emit('response.function_call_arguments.done', { item_id: call.item.id, output_index: call.outputIndex, arguments: args });
            emit('response.output_item.done', { output_index: call.outputIndex, item: { ...call.item, arguments: args, status: 'completed' } });
        };
        // Text after a tool call closes it (later pieces of it are dropped; `done` has it whole).
        const closeTools = () => { for (const call of calls.values()) if (call.open && call.args) finishCall(call, call.args); };
        const emit = (type, data) => send(type, { type, sequence_number: seq++, ...data });
        const message = (status, content) => ({ type: 'message', id: ctx.messageId, status, role: 'assistant', content });
        const self = module.exports;
        return {
            start() {
                const r = self.response(ctx, { status: 'in_progress' });
                emit('response.created', { response: r });
                emit('response.in_progress', { response: r });
            },
            text(delta) {
                closeTools();
                if (text === null) {
                    outputIndex += 1;
                    textIndex = outputIndex;
                    text = '';
                    emit('response.output_item.added', { output_index: outputIndex, item: message('in_progress', []) });
                    emit('response.content_part.added', { item_id: ctx.messageId, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
                }
                text += delta;
                emit('response.output_text.delta', { item_id: ctx.messageId, output_index: textIndex, content_index: 0, delta, logprobs: [] });
            },
            /** A piece of a tool call's arguments: its function_call item opens on the first one. */
            toolCallDelta(delta) {
                let call = calls.get(delta.index);
                if (!call) {
                    outputIndex += 1;
                    call = { outputIndex, args: '', open: true, item: { type: 'function_call', id: `fc_${delta.id}`, call_id: delta.id, name: delta.name, arguments: '', status: 'in_progress' } };
                    calls.set(delta.index, call);
                    emit('response.output_item.added', { output_index: call.outputIndex, item: call.item });
                }
                if (!call.open || !delta.arguments) return;
                call.args += delta.arguments;
                emit('response.function_call_arguments.delta', { item_id: call.item.id, output_index: call.outputIndex, delta: delta.arguments });
            },
            done(response) {
                if (text !== null) {
                    const part = { type: 'output_text', text, annotations: [] };
                    emit('response.output_text.done', { item_id: ctx.messageId, output_index: textIndex, content_index: 0, text, logprobs: [] });
                    emit('response.content_part.done', { item_id: ctx.messageId, output_index: textIndex, content_index: 0, part });
                    emit('response.output_item.done', { output_index: textIndex, item: message('completed', [part]) });
                }
                (response.toolCalls ?? []).forEach((tc, i) => {
                    const args = JSON.stringify(tc.input ?? {});
                    const call = calls.get(i);
                    if (call) {
                        // Streamed: the item ends with the arguments as they were sent.
                        if (call.open) finishCall(call, call.args || args);
                        return;
                    }
                    outputIndex += 1;
                    const item = { type: 'function_call', id: `fc_${tc.id}`, call_id: tc.id, name: tc.name, arguments: '', status: 'in_progress' };
                    emit('response.output_item.added', { output_index: outputIndex, item });
                    emit('response.function_call_arguments.delta', { item_id: item.id, output_index: outputIndex, delta: args });
                    emit('response.function_call_arguments.done', { item_id: item.id, output_index: outputIndex, arguments: args });
                    emit('response.output_item.done', { output_index: outputIndex, item: { ...item, arguments: args, status: 'completed' } });
                });
                const final = { ...response, message: text ?? response.message };
                const done = self.response(ctx, { output: self.output(final, ctx), usage: response.usage ?? {}, stopReason: response.stopReason });
                emit(done.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: done });
            },
            /**
             * After the stream started: `response.failed` (the spec's terminal event) then an `error`
             * event — flat code/message/param as the spec defines it, plus a nested `error` object,
             * which is what makes the official SDKs throw instead of returning a partial response.
             */
            error(body) {
                const { code, message, param } = body.error;
                emit('response.failed', { response: self.response(ctx, { status: 'failed', error: { code: code ?? 'server_error', message } }) });
                emit('error', { code, message, param, error: { code, message, param, type: body.error.type } });
            },
        };
    },
};
