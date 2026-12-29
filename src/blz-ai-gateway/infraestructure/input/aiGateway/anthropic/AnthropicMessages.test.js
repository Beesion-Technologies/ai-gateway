// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Anthropic = require('./AnthropicMessages');

describe('AnthropicMessages.toLlmRequest', () => {
    test('system, sampling and stop sequences → the gateway request', () => {
        const out = Anthropic.toLlmRequest({
            model: 'claude-x', max_tokens: 100, temperature: 0.2, top_p: 0.9, stop_sequences: ['FIN'],
            system: [{ type: 'text', text: 'Sé breve.', cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: 'hola' }], metadata: { user_id: 'x' },
        });
        expect(out).toEqual({
            model: 'claude-x', stream: false,
            request: {
                llm: { model: 'claude-x', maxTokens: 100, temperature: 0.2, topP: 0.9, stopSequences: ['FIN'] },
                messages: [{ role: 'system', content: 'Sé breve.' }, { role: 'user', content: 'hola' }],
            },
        });
    });

    test('a tool round trip: tool_use → tool_calls, tool_result → tool messages before the user text', () => {
        const { request } = Anthropic.toLlmRequest({
            model: 'm', max_tokens: 10,
            tools: [{ name: 'get_weather', description: 'clima', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
            tool_choice: { type: 'any' },
            messages: [
                { role: 'user', content: '¿clima?' },
                { role: 'assistant', content: [
                    { type: 'thinking', thinking: '...', signature: 's' },
                    { type: 'text', text: 'Consulto.' },
                    { type: 'tool_use', id: 'tu1', name: 'get_weather', input: { city: 'BA' } },
                ] },
                { role: 'user', content: [
                    { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'soleado' }] },
                    { type: 'text', text: 'gracias' },
                ] },
            ],
        });
        expect(request.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: 'clima', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }]);
        expect(request.tool_choice).toBe('required');
        expect(request.messages).toEqual([
            { role: 'user', content: '¿clima?' },
            { role: 'assistant', content: 'Consulto.', tool_calls: [{ id: 'tu1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"BA"}' } }] },
            { role: 'tool', tool_call_id: 'tu1', content: 'soleado' },
            { role: 'user', content: 'gracias' },
        ]);
    });

    test('images and PDFs → image_url / file parts; a failed tool result stays visible to the model', () => {
        const { request } = Anthropic.toLlmRequest({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: [
            { type: 'tool_result', tool_use_id: 't', content: 'timeout', is_error: true },
            { type: 'text', text: 'mirá' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
            { type: 'document', title: 'f.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'BBB' } },
        ] }] });
        expect(request.messages).toEqual([
            { role: 'tool', tool_call_id: 't', content: '[tool error] timeout' },
            { role: 'user', content: [
                { type: 'text', text: 'mirá' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
                { type: 'file', file: { filename: 'f.pdf', file_data: 'data:application/pdf;base64,BBB' } },
            ] },
        ]);
    });

    test.each([
        [{ messages: [{ role: 'user', content: 'x' }], max_tokens: 1 }, 'invalid_request'],
        [{ model: 'm', messages: [{ role: 'user', content: 'x' }] }, 'invalid_request'],
        [{ model: 'm', max_tokens: 1, messages: [] }, 'invalid_request'],
        [{ model: 'm', max_tokens: 1, top_k: 5, messages: [{ role: 'user', content: 'x' }] }, 'unsupported_parameter'],
        [{ model: 'm', max_tokens: 1, thinking: { type: 'enabled', budget_tokens: 10 }, messages: [{ role: 'user', content: 'x' }] }, 'unsupported_parameter'],
        [{ model: 'm', max_tokens: 1, tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [{ role: 'user', content: 'x' }] }, 'unsupported_tool'],
        [{ model: 'm', max_tokens: 1, tools: [{ name: 't' }], tool_choice: { type: 'auto', disable_parallel_tool_use: true }, messages: [{ role: 'user', content: 'x' }] }, 'unsupported_parameter'],
        [{ model: 'm', max_tokens: 1, messages: [{ role: 'system', content: 'x' }] }, 'invalid_request'],
        [{ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: [{ type: 'search_result' }] }] }, 'unsupported_content'],
    ])('rejects %j with 400 %s', (body, code) => {
        expect(() => Anthropic.toLlmRequest(body)).toThrow(expect.objectContaining({ httpStatus: 400, code }));
    });
});

describe('AnthropicMessages responses', () => {
    test('message: text then tool_use blocks, usage with cache tokens, stop reason', () => {
        const msg = Anthropic.message({ message: 'Consulto.', toolCalls: [{ id: 't1', name: 'f', input: { a: 1 } }], stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0 } }, { id: 'msg_1', model: 'gpt-x' });
        expect(msg).toEqual({
            id: 'msg_1', type: 'message', role: 'assistant', model: 'gpt-x',
            content: [{ type: 'text', text: 'Consulto.' }, { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }],
            stop_reason: 'tool_use', stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 100 },
        });
    });

    test('stream writer: event sequence for text + a tool call', () => {
        const events = [];
        const w = Anthropic.streamWriter({ id: 'msg_1', model: 'm' }, (e, d) => events.push([e, d.index, d.delta?.type ?? d.content_block?.type ?? null]));
        w.start(); w.text('Ho'); w.text('la');
        w.done({ toolCalls: [{ id: 't', name: 'f', input: {} }], stopReason: 'tool_use', usage: {} });
        expect(events).toEqual([
            ['message_start', undefined, null],
            ['content_block_start', 0, 'text'], ['content_block_delta', 0, 'text_delta'], ['content_block_delta', 0, 'text_delta'], ['content_block_stop', 0, null],
            ['content_block_start', 1, 'tool_use'], ['content_block_delta', 1, 'input_json_delta'], ['content_block_stop', 1, null],
            ['message_delta', undefined, null], ['message_stop', undefined, null],
        ]);
    });

    test.each([
        [{ httpStatus: 402, code: 'BUDGET_EXCEEDED' }, 402, 'billing_error'],
        [{ httpStatus: 429, code: 'QUOTA_EXCEEDED', headers: { 'Retry-After': '7' } }, 429, 'rate_limit_error'],
        [{ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' }, 503, 'overloaded_error'],
        [{ httpStatus: 504, code: 'PROVIDER_TIMEOUT' }, 504, 'timeout_error'],
        [{ httpStatus: 404, code: 'model_not_found' }, 404, 'not_found_error'],
    ])('error %j → %i %s', (props, status, type) => {
        const out = Anthropic.error(Object.assign(new Error('x'), props));
        expect(out.status).toBe(status);
        expect(out.body).toEqual({ type: 'error', error: { type, message: 'x', code: props.code } });
        if (props.headers) expect(out.headers).toEqual(props.headers);
    });

    test('count_tokens: a local estimate over messages and tools; no max_tokens needed', () => {
        const { inputTokens } = Anthropic.countTokens({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(400) }] });
        expect(inputTokens).toBeGreaterThanOrEqual(100);
        expect(() => Anthropic.countTokens({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    });
});
