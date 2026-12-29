// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockPost = jest.fn();

jest.mock('axios', () => ({ post: (...args) => mockPost(...args) }));

const CohereAdapter = require('./CohereAdapter');

function chatResponse(overrides = {}) {
    return {
        data: {
            finish_reason: 'COMPLETE',
            message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
            usage: { tokens: { input_tokens: 10, output_tokens: 5 } },
            ...overrides
        }
    };
}

describe('CohereAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new CohereAdapter();
        mockPost.mockReset();
    });

    test('posts to Cohere\'s v2 chat endpoint with Bearer auth and stream: false', async () => {
        mockPost.mockResolvedValue(chatResponse());

        await adapter.send('co-test', { llm: {}, messages: [{ role: 'user', content: 'hi' }] });

        const [url, payload, config] = mockPost.mock.calls[0];
        expect(url).toBe('https://api.cohere.com/v2/chat');
        expect(payload.stream).toBe(false);
        expect(config.headers.Authorization).toBe('Bearer co-test');
    });

    test('defaults to command-a-03-2025 when llm.model is omitted', async () => {
        mockPost.mockResolvedValue(chatResponse());

        await adapter.send('co-test', { llm: {}, messages: [] });

        expect(mockPost.mock.calls[0][1].model).toBe('command-a-03-2025');
    });

    test('respects an explicit llm.model override', async () => {
        mockPost.mockResolvedValue(chatResponse());

        await adapter.send('co-test', { llm: { model: 'command-r-08-2024' }, messages: [] });

        expect(mockPost.mock.calls[0][1].model).toBe('command-r-08-2024');
    });

    test('sends max_tokens for llm.maxTokens', async () => {
        mockPost.mockResolvedValue(chatResponse());

        await adapter.send('co-test', { llm: { maxTokens: 500 }, messages: [] });

        expect(mockPost.mock.calls[0][1].max_tokens).toBe(500);
    });

    describe('tool_choice mapping', () => {
        test('"required" maps to Cohere\'s "REQUIRED"', async () => {
            mockPost.mockResolvedValue(chatResponse());

            await adapter.send('co-test', {
                llm: {}, messages: [], tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'required'
            });

            expect(mockPost.mock.calls[0][1].tool_choice).toBe('REQUIRED');
        });

        test('"none" maps to Cohere\'s "NONE"', async () => {
            mockPost.mockResolvedValue(chatResponse());

            await adapter.send('co-test', {
                llm: {}, messages: [], tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'none'
            });

            expect(mockPost.mock.calls[0][1].tool_choice).toBe('NONE');
        });

        test('"auto" (and omitted) is left out entirely — Cohere auto-decides', async () => {
            mockPost.mockResolvedValue(chatResponse());

            await adapter.send('co-test', {
                llm: {}, messages: [], tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'auto'
            });

            expect(mockPost.mock.calls[0][1]).not.toHaveProperty('tool_choice');
        });

        test('no tools → no tool_choice, no tools field at all', async () => {
            mockPost.mockResolvedValue(chatResponse());

            await adapter.send('co-test', { llm: {}, messages: [] });

            const payload = mockPost.mock.calls[0][1];
            expect(payload).not.toHaveProperty('tools');
            expect(payload).not.toHaveProperty('tool_choice');
        });
    });

    test('normalizes a plain-text response, joining multiple text blocks', async () => {
        mockPost.mockResolvedValue(chatResponse({
            message: { role: 'assistant', content: [{ type: 'text', text: 'hi ' }, { type: 'text', text: 'there' }] }
        }));

        const response = await adapter.send('co-test', { llm: {}, messages: [] });

        expect(response).toEqual({
            message: 'hi there',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, total: 15, cacheWriteTokens: 0, cacheReadTokens: 0 },
            latency: expect.any(Number)
        });
    });

    test('normalizes a tool-call response', async () => {
        mockPost.mockResolvedValue(chatResponse({
            finish_reason: 'TOOL_CALL',
            message: {
                role: 'assistant',
                content: [],
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"weather"}' } }]
            }
        }));

        const response = await adapter.send('co-test', { llm: {}, messages: [] });

        expect(response.stopReason).toBe('tool_use');
        expect(response.toolCalls).toEqual([{ id: 'call_1', name: 'lookup', input: { q: 'weather' } }]);
    });

    test('wraps an HTTP error response with .status for the circuit breaker', async () => {
        const err = new Error('boom');
        err.response = { status: 429, data: { message: 'rate limited' } };
        mockPost.mockRejectedValue(err);

        await expect(adapter.send('co-test', { llm: {}, messages: [] })).rejects.toMatchObject({ status: 429 });
    });

    test('a network-level error with no response is rethrown as-is', async () => {
        const err = new Error('connect ECONNREFUSED');
        mockPost.mockRejectedValue(err);

        await expect(adapter.send('co-test', { llm: {}, messages: [] })).rejects.toThrow('connect ECONNREFUSED');
    });
});
