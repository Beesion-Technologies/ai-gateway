// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockCreate = jest.fn();
const mockStream = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
    return jest.fn().mockImplementation(() => ({
        messages: { create: mockCreate, stream: mockStream }
    }));
});

const ClaudeAdapter = require('./ClaudeAdapter');

// Scoped to the streaming/non-streaming call routing fixed 2026-08-26 — not
// full coverage of every message/tool translation branch in this adapter.
describe('ClaudeAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new ClaudeAdapter();
        mockCreate.mockReset();
        mockStream.mockReset();
    });

    function claudeMessage(overrides = {}) {
        return {
            content: [{ type: 'text', text: 'hi there' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
            ...overrides
        };
    }

    test('non-streaming request calls messages.create(), never messages.stream()', async () => {
        mockCreate.mockResolvedValue(claudeMessage());

        const response = await adapter.send('sk-test', {
            llm: { id: 'Claude' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        expect(mockCreate).toHaveBeenCalledTimes(1);
        expect(mockStream).not.toHaveBeenCalled();
        expect(response.message).toBe('hi there');
        expect(response.stopReason).toBe('end_turn');
    });

    test('messages.create() is never called with a stream flag — that was the original bug', async () => {
        mockCreate.mockResolvedValue(claudeMessage());

        await adapter.send('sk-test', {
            llm: { id: 'Claude' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        const [params] = mockCreate.mock.calls[0];
        expect(params).not.toHaveProperty('stream');
    });

    test('responseFormat: "stream" calls messages.stream() and resolves via finalMessage(), never messages.create()', async () => {
        const finalMessage = jest.fn(async () => claudeMessage({ content: [{ type: 'text', text: 'streamed reply' }] }));
        mockStream.mockReturnValue({ finalMessage });

        const response = await adapter.send('sk-test', {
            llm: { id: 'Claude', responseFormat: 'stream' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        expect(mockStream).toHaveBeenCalledTimes(1);
        expect(mockCreate).not.toHaveBeenCalled();
        expect(finalMessage).toHaveBeenCalledTimes(1);
        expect(response.message).toBe('streamed reply');
    });

    test('messages.stream() is never called with a stream flag either — the SDK infers it from the method itself', async () => {
        const finalMessage = jest.fn(async () => claudeMessage());
        mockStream.mockReturnValue({ finalMessage });

        await adapter.send('sk-test', {
            llm: { id: 'Claude', responseFormat: 'stream' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        const [params] = mockStream.mock.calls[0];
        expect(params).not.toHaveProperty('stream');
    });

    test('streamed and non-streamed responses normalize to the same shape (usage, stopReason)', async () => {
        mockStream.mockReturnValue({ finalMessage: async () => claudeMessage() });
        const streamed = await adapter.send('sk-test', {
            llm: { id: 'Claude', responseFormat: 'stream' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        mockCreate.mockResolvedValue(claudeMessage());
        const nonStreamed = await adapter.send('sk-test', {
            llm: { id: 'Claude' },
            messages: [{ role: 'user', content: 'hi' }]
        });

        expect(streamed).toEqual(expect.objectContaining({
            message: nonStreamed.message,
            stopReason: nonStreamed.stopReason,
            usage: expect.objectContaining({ inputTokens: 10, outputTokens: 5 })
        }));
    });
});

describe('ClaudeAdapter.stream — tool call deltas', () => {
    const toolMessage = {
        content: [{ type: 'text', text: 'Miro.' }, { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'BA' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
    };
    const sdkStream = (events, final) => ({
        async *[Symbol.asyncIterator]() { yield* events; },
        finalMessage: async () => final,
    });
    const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };

    beforeEach(() => mockStream.mockReset());

    test('tool_use blocks become tool_call_delta events indexed among tool calls, not content blocks', async () => {
        mockStream.mockReturnValue(sdkStream([
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Miro.' } },
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"BA"}' } },
        ], toolMessage));

        const out = await collect(new ClaudeAdapter().stream('k', { llm: { id: 'Claude' }, messages: [{ role: 'user', content: 'clima' }] }));
        expect(out.slice(0, -1)).toEqual([
            { type: 'text', text: 'Miro.' },
            { type: 'tool_call_delta', index: 0, id: 'tu_1', name: 'get_weather', arguments: '' },
            { type: 'tool_call_delta', index: 0, arguments: '{"city":' },
            { type: 'tool_call_delta', index: 0, arguments: '"BA"}' },
        ]);
        expect(out.at(-1).response.toolCalls).toEqual([{ id: 'tu_1', name: 'get_weather', input: { city: 'BA' } }]);
    });

    test('structured output (forced respond_with tool): no tool call deltas', async () => {
        const final = { content: [{ type: 'tool_use', id: 'tu_1', name: 'respond_with_answer', input: { ok: true } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
        mockStream.mockReturnValue(sdkStream([
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'respond_with_answer', input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"ok":true}' } },
        ], final));
        const request = { llm: { id: 'Claude' }, messages: [{ role: 'user', content: 'x' }], responseFormat: { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' } } } };
        const out = await collect(new ClaudeAdapter().stream('k', request));
        expect(out.some(e => e.type === 'tool_call_delta')).toBe(false);
    });
});

describe('ClaudeAdapter._buildParams — tools', () => {
    const adapter = new ClaudeAdapter();
    const tools = [{ type: 'function', function: { name: 'get_weather', description: 'd', parameters: { type: 'object' } } }];
    const base = { llm: { model: 'claude-x' }, messages: [{ role: 'user', content: 'hola' }], tools };

    test.each([
        [undefined, { type: 'auto' }],
        ['auto', { type: 'auto' }],
        ['required', { type: 'any' }],
        ['none', { type: 'none' }],
        [{ type: 'function', function: { name: 'get_weather' } }, { type: 'tool', name: 'get_weather' }],
    ])('tool_choice %j → %j', (tc, expected) => {
        expect(adapter._buildParams({ ...base, tool_choice: tc }).tool_choice).toEqual(expected);
    });

    test('assistant text written before the tool calls is kept ahead of the tool_use blocks', () => {
        const params = adapter._buildParams({ ...base, messages: [
            { role: 'user', content: 'tiempo?' },
            { role: 'assistant', content: 'Lo consulto.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"BA"}' } }] },
            { role: 'tool', tool_call_id: 't1', content: 'soleado' },
        ] });
        expect(params.messages[1].content).toEqual([
            { type: 'text', text: 'Lo consulto.' },
            { type: 'tool_use', id: 't1', name: 'get_weather', input: { city: 'BA' } },
        ]);
    });
});

describe('ClaudeAdapter — structured outputs through a forced tool', () => {
    const adapter = new ClaudeAdapter();
    const rf = { type: 'json_schema', json_schema: { name: 'weather', schema: { type: 'object', properties: { temp: { type: 'number' } }, required: ['temp'] } } };
    const userTool = { type: 'function', function: { name: 'lookup', description: 'd', parameters: { type: 'object' } } };
    const base = { llm: { model: 'claude-x' }, messages: [{ role: 'user', content: 'clima?' }] };

    test('alone: the output tool carries the schema and is forced', () => {
        const params = adapter._buildParams({ ...base, responseFormat: rf });
        expect(params.tools).toEqual([{ name: 'respond_with_weather', description: expect.any(String), input_schema: rf.json_schema.schema }]);
        expect(params.tool_choice).toEqual({ type: 'tool', name: 'respond_with_weather' });
        expect(adapter._buildParams({ ...base, responseFormat: { type: 'json_object' } }).tools[0]).toMatchObject({ name: 'respond_with_json', input_schema: { type: 'object' } });
    });

    test('with the caller\'s tools: any tool (theirs or the output); "none" forces the output; a specific choice is kept', () => {
        expect(adapter._buildParams({ ...base, tools: [userTool], responseFormat: rf }).tool_choice).toEqual({ type: 'any' });
        expect(adapter._buildParams({ ...base, tools: [userTool], tool_choice: 'none', responseFormat: rf }).tool_choice).toEqual({ type: 'tool', name: 'respond_with_weather' });
        expect(adapter._buildParams({ ...base, tools: [userTool], tool_choice: { type: 'function', function: { name: 'lookup' } }, responseFormat: rf }).tool_choice).toEqual({ type: 'tool', name: 'lookup' });
    });

    test('send(): the output tool call comes back as the JSON message, end_turn', async () => {
        mockCreate.mockResolvedValueOnce({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'respond_with_weather', input: { temp: 21 } }], usage: { input_tokens: 5, output_tokens: 3 } });
        const out = await adapter.send('k', { ...base, responseFormat: rf });
        expect(out).toMatchObject({ message: '{"temp":21}', toolCalls: [], stopReason: 'end_turn' });
    });

    test('stream(): the JSON is sent as one text event before done', async () => {
        mockStream.mockReturnValueOnce({
            async *[Symbol.asyncIterator]() { /* forced tool: no text deltas */ },
            finalMessage: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'respond_with_weather', input: { temp: 21 } }], usage: { input_tokens: 5, output_tokens: 3 } }),
        });
        const events = [];
        for await (const e of adapter.stream('k', { ...base, responseFormat: rf })) events.push(e);
        expect(events[0]).toEqual({ type: 'text', text: '{"temp":21}' });
        expect(events[1].response).toMatchObject({ message: '{"temp":21}', stopReason: 'end_turn' });
    });
});
