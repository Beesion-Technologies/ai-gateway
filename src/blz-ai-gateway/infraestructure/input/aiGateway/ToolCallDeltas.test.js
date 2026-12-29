// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Streamed tool calls: `tool_call_delta` events reach every streaming endpoint as
// incremental argument pieces, checked with the official SDKs as clients (they
// reassemble the pieces into the final message). A tool call that was not streamed
// (e.g. Secure Data on) still arrives whole at `done`.
const OpenAI = require('openai');
const AnthropicSdk = require('@anthropic-ai/sdk');
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const KEY = 'gw-user-key';
const auth = { authenticate: async (headers) => (headers.authorization === `Bearer ${KEY}` || headers['x-api-key'] === KEY)
    ? { valid: true, principal: { sub: 'jdoe', roles: [] } }
    : { valid: false, reason: 'Unauthorized' } };

const USAGE = { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
const TOOL_CALLS = [
    { id: 'call_1', name: 'get_weather', input: { city: 'Buenos Aires' } },
    { id: 'call_2', name: 'get_time', input: { tz: 'UTC' } },
];
const DONE = { type: 'done', response: { message: 'Miro.', toolCalls: TOOL_CALLS, stopReason: 'tool_use', usage: USAGE } };

/** Both calls streamed in pieces. */
function* streamed() {
    yield { type: 'text', text: 'Miro.' };
    yield { type: 'tool_call_delta', index: 0, id: 'call_1', name: 'get_weather', arguments: '' };
    yield { type: 'tool_call_delta', index: 0, arguments: '{"city":' };
    yield { type: 'tool_call_delta', index: 0, arguments: '"Buenos Aires"}' };
    yield { type: 'tool_call_delta', index: 1, id: 'call_2', name: 'get_time', arguments: '{"tz":"UTC"}' };
    yield DONE;
}

/** Only the first call streamed (the second arrives whole at done). */
function* partly() {
    yield { type: 'text', text: 'Miro.' };
    yield { type: 'tool_call_delta', index: 0, id: 'call_1', name: 'get_weather', arguments: '{"city":"Buenos Aires"}' };
    yield DONE;
}

describe('streamed tool call deltas', () => {
    let adapter, baseURL, ai, events, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmStream: jest.fn(async () => (async function* () { yield* events(); })()),
            llmResolveModel: jest.fn(async (model) => ({ id: model, adapterId: 'OpenAI', providerModel: model, type: 'chat' })),
            llmListAllModels: jest.fn(async () => []),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        baseURL = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });

    const openai = () => new OpenAI({ apiKey: KEY, baseURL: `${baseURL}/v1`, maxRetries: 0 });
    const anthropic = () => new AnthropicSdk({ apiKey: KEY, baseURL, maxRetries: 0 });

    describe.each([['all streamed', streamed], ['one streamed, one whole', partly]])('%s', (_name, source) => {
        beforeEach(() => { events = source; });

        test('chat completions: chunks carry tool_calls deltas, the SDK reassembles both calls', async () => {
            const runner = openai().chat.completions.stream({ model: 'm', messages: [{ role: 'user', content: 'clima' }] });
            const chunks = [];
            runner.on('chunk', c => chunks.push(c));
            const final = await runner.finalChatCompletion();

            const calls = final.choices[0].message.tool_calls;
            expect(calls.map(c => [c.id, c.function.name, JSON.parse(c.function.arguments)])).toEqual([
                ['call_1', 'get_weather', { city: 'Buenos Aires' }],
                ['call_2', 'get_time', { tz: 'UTC' }],
            ]);
            expect(final.choices[0].finish_reason).toBe('tool_calls');
            // The id is sent once per call, never repeated (the SDK would concatenate it).
            const ids = chunks.flatMap(c => c.choices[0]?.delta?.tool_calls ?? []).filter(tc => tc.id).map(tc => tc.id);
            expect(ids).toEqual(['call_1', 'call_2']);
        });

        test('anthropic messages: tool_use blocks with input_json_delta pieces, finalMessage has both inputs', async () => {
            const stream = anthropic().messages.stream({ model: 'm', max_tokens: 50, messages: [{ role: 'user', content: 'clima' }] });
            const raw = [];
            stream.on('streamEvent', e => raw.push(e));
            const msg = await stream.finalMessage();

            expect(msg.content).toEqual([
                { type: 'text', text: 'Miro.' },
                { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Buenos Aires' } },
                { type: 'tool_use', id: 'call_2', name: 'get_time', input: { tz: 'UTC' } },
            ]);
            // Blocks are sequential: every start is followed by its stop before the next start.
            const opens = raw.filter(e => e.type === 'content_block_start').map(e => e.index);
            const stops = raw.filter(e => e.type === 'content_block_stop').map(e => e.index);
            expect(opens).toEqual([0, 1, 2]);
            expect(stops).toEqual([0, 1, 2]);
        });

        test('responses: function_call items with argument deltas, finalResponse has both calls', async () => {
            const stream = openai().responses.stream({ model: 'm', input: 'clima' });
            const final = await stream.finalResponse();

            const calls = final.output.filter(i => i.type === 'function_call');
            expect(calls.map(c => [c.call_id, c.name, JSON.parse(c.arguments)])).toEqual([
                ['call_1', 'get_weather', { city: 'Buenos Aires' }],
                ['call_2', 'get_time', { tz: 'UTC' }],
            ]);
        });
    });

    test('streamed pieces arrive before the end of the reply (chat completions)', async () => {
        events = streamed;
        const runner = openai().chat.completions.stream({ model: 'm', messages: [{ role: 'user', content: 'clima' }] });
        const pieces = [];
        runner.on('chunk', c => {
            for (const tc of c.choices[0]?.delta?.tool_calls ?? []) pieces.push(tc.function.arguments);
        });
        await runner.finalChatCompletion();
        expect(pieces).toEqual(['', '{"city":', '"Buenos Aires"}', '{"tz":"UTC"}']);
    });
});
