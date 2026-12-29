// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockCreate = jest.fn();
let lastConstructorOpts;

jest.mock('openai', () => {
    return jest.fn().mockImplementation((opts) => {
        lastConstructorOpts = opts;
        return { chat: { completions: { create: mockCreate } } };
    });
});

const GroqAdapter = require('./GroqAdapter');

function completion(overrides = {}) {
    return {
        choices: [{ message: { content: 'hi there', tool_calls: undefined } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        ...overrides
    };
}

describe('GroqAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new GroqAdapter();
        mockCreate.mockReset();
        lastConstructorOpts = undefined;
    });

    test('points the OpenAI SDK client at Groq\'s baseURL', async () => {
        mockCreate.mockResolvedValue(completion());

        await adapter.send('gsk-test', { llm: {}, messages: [{ role: 'user', content: 'hi' }] });

        expect(lastConstructorOpts).toEqual({ apiKey: 'gsk-test', baseURL: 'https://api.groq.com/openai/v1' });
    });

    test('defaults to openai/gpt-oss-120b when llm.model is omitted', async () => {
        mockCreate.mockResolvedValue(completion());

        await adapter.send('gsk-test', { llm: {}, messages: [{ role: 'user', content: 'hi' }] });

        expect(mockCreate.mock.calls[0][0].model).toBe('openai/gpt-oss-120b');
    });

    test('respects an explicit llm.model override', async () => {
        mockCreate.mockResolvedValue(completion());

        await adapter.send('gsk-test', { llm: { model: 'openai/gpt-oss-20b' }, messages: [] });

        expect(mockCreate.mock.calls[0][0].model).toBe('openai/gpt-oss-20b');
    });

    test('sends max_tokens (not max_completion_tokens) for llm.maxTokens', async () => {
        mockCreate.mockResolvedValue(completion());

        await adapter.send('gsk-test', { llm: { maxTokens: 500 }, messages: [] });

        const params = mockCreate.mock.calls[0][0];
        expect(params.max_tokens).toBe(500);
        expect(params).not.toHaveProperty('max_completion_tokens');
    });

    test('normalizes a plain-text response', async () => {
        mockCreate.mockResolvedValue(completion());

        const response = await adapter.send('gsk-test', { llm: {}, messages: [{ role: 'user', content: 'hi' }] });

        expect(response).toEqual({
            message: 'hi there',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, total: 15, cacheWriteTokens: 0, cacheReadTokens: 0 },
            latency: expect.any(Number)
        });
    });

    test('normalizes a tool-call response', async () => {
        mockCreate.mockResolvedValue(completion({
            choices: [{
                message: {
                    content: null,
                    tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"q":"weather"}' } }]
                }
            }]
        }));

        const response = await adapter.send('gsk-test', { llm: {}, messages: [] });

        expect(response.stopReason).toBe('tool_use');
        expect(response.toolCalls).toEqual([{ id: 'call_1', name: 'lookup', input: { q: 'weather' } }]);
    });
});
