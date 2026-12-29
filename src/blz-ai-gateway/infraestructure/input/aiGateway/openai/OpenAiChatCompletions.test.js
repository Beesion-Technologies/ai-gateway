// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OpenAi = require('./OpenAiChatCompletions');

describe('OpenAiChatCompletions.toLlmRequest', () => {
    test('maps the OpenAI body to an llmCall request; llm.id is left to the model resolution', () => {
        const { request, stream, includeUsage, model } = OpenAi.toLlmRequest({
            model: 'claude-sonnet-4-6', max_tokens: 200, temperature: 0.2, top_p: 0.9, stop: 'FIN',
            presence_penalty: 0.1, frequency_penalty: 0.3, user: 'ignored', stream: true, stream_options: { include_usage: true },
            messages: [
                { role: 'developer', content: [{ type: 'text', text: 'Sé breve.' }] },
                { role: 'user', content: 'Hola' },
                { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 't1', content: 'ok' },
            ],
            tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
            tool_choice: { type: 'function', function: { name: 'f' } },
        });
        expect(request).toEqual({
            llm: { model: 'claude-sonnet-4-6', maxTokens: 200, temperature: 0.2, topP: 0.9, stopSequences: ['FIN'], presencePenalty: 0.1, frequencyPenalty: 0.3 },
            messages: [
                { role: 'system', content: 'Sé breve.' },
                { role: 'user', content: 'Hola' },
                { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 't1', content: 'ok' },
            ],
            tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
            tool_choice: { type: 'function', function: { name: 'f' } },
        });
        expect({ stream, includeUsage, model }).toEqual({ stream: true, includeUsage: true, model: 'claude-sonnet-4-6' });
    });

    test('max_completion_tokens wins over max_tokens', () => {
        const r = OpenAi.toLlmRequest({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], max_tokens: 10, max_completion_tokens: 20 });
        expect(r.request.llm).toEqual({ model: 'gpt-4o-mini', maxTokens: 20 });
        expect(r).toMatchObject({ stream: false, model: 'gpt-4o-mini' });
    });

    test.each([
        [{ model: 'm' }, 'messages must be a non-empty array'],
        [{ messages: [{ role: 'user', content: 'x' }] }, 'model is required'],
        [{ model: 'm', messages: [{ role: 'user', content: 'x' }], n: 2 }, 'Only n=1'],
        [{ model: 'm', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema', json_schema: {} } }, 'needs a name and a schema'],
        [{ model: 'm', messages: [{ role: 'function', content: 'x' }] }, 'role "function" is not supported'],
        [{ model: 'm', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f' } }], tool_choice: { type: 'allowed_tools' } }, 'is not supported'],
    ])('rejects unsupported requests with 400 (%#)', (body, message) => {
        expect(() => OpenAi.toLlmRequest(body)).toThrow(message);
        try { OpenAi.toLlmRequest(body); } catch (err) { expect(err.httpStatus).toBe(400); }
    });
});

describe('OpenAiChatCompletions responses', () => {
    const ctx = { id: 'chatcmpl-1', created: 1, model: 'm' };

    test('completion: text reply', () => {
        expect(OpenAi.completion({ message: 'Hola', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 3 } }, ctx)).toEqual({
            id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Hola' }, logprobs: null, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 0 } },
        });
    });

    test('completion: tool calls, arguments as a JSON string', () => {
        const c = OpenAi.completion({ message: null, toolCalls: [{ id: 't1', name: 'f', input: { a: 1 } }], stopReason: 'tool_use', usage: {} }, ctx);
        expect(c.choices[0]).toMatchObject({
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
        });
    });

    test('chunk and usage chunk', () => {
        expect(OpenAi.chunk(ctx, { content: 'x' })).toEqual({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'x' }, logprobs: null, finish_reason: null }] });
        expect(OpenAi.chunk(ctx, null, null, { prompt_tokens: 1 })).toMatchObject({ choices: [], usage: { prompt_tokens: 1 } });
    });

    test('errors: keep httpStatus/code, map the rest by message', () => {
        expect(OpenAi.error(Object.assign(new Error('blocked'), { httpStatus: 400, code: 'SENSITIVE_DATA_POLICY_VIOLATION' }))).toEqual({
            status: 400, body: { error: { message: 'blocked', type: 'invalid_request_error', param: null, code: 'SENSITIVE_DATA_POLICY_VIOLATION' } }, headers: {},
        });
        expect(OpenAi.error(new Error('Adapter "X" not registered')).status).toBe(404);
        expect(OpenAi.error(new Error('[LlmProvider] 429 Rate Limit Exceeded: ...')).body.error.type).toBe('rate_limit_error');
        expect(OpenAi.error(new Error('boom')).status).toBe(500);
    });

    test('errors: a typed error\'s headers (Retry-After) are returned for the response', () => {
        const GatewayError = require('../../../../application/helper/GatewayError');
        const out = OpenAi.error(new GatewayError(429, 'PROVIDER_RATE_LIMITED', 'slow down', { headers: { 'Retry-After': '3' } }));
        expect(out).toMatchObject({ status: 429, headers: { 'Retry-After': '3' }, body: { error: { type: 'rate_limit_error', code: 'PROVIDER_RATE_LIMITED' } } });
        // an untyped error never leaks whatever headers it carries
        expect(OpenAi.error(Object.assign(new Error('x'), { headers: { 'set-cookie': 'a' } })).headers).toEqual({});
    });
});
