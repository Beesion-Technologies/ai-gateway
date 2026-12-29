// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockCreate = jest.fn();

jest.mock('openai', () => jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } })));

const OpenAIAdapter = require('./OpenAIAdapter');

describe('OpenAIAdapter.stream — tool call deltas', () => {
    const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };
    const chunks = (list) => (async function* () { yield* list; })();
    const delta = (d) => ({ choices: [{ delta: d }] });

    beforeEach(() => mockCreate.mockReset());

    test('each tool_calls chunk becomes a tool_call_delta (id/name only when the provider sends them)', async () => {
        mockCreate.mockResolvedValue(chunks([
            delta({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
            delta({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
            delta({ tool_calls: [{ index: 0, function: { arguments: '"BA"}' } }] }),
            delta({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'get_time', arguments: '{}' } }] }),
            { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        ]));

        const out = await collect(new OpenAIAdapter().stream('k', { llm: { id: 'OpenAI', model: 'gpt-x' }, messages: [{ role: 'user', content: 'clima' }] }));
        expect(out.slice(0, -1)).toEqual([
            { type: 'tool_call_delta', index: 0, id: 'call_1', name: 'get_weather', arguments: '' },
            { type: 'tool_call_delta', index: 0, arguments: '{"city":' },
            { type: 'tool_call_delta', index: 0, arguments: '"BA"}' },
            { type: 'tool_call_delta', index: 1, id: 'call_2', name: 'get_time', arguments: '{}' },
        ]);
        expect(out.at(-1).response.toolCalls).toEqual([
            { id: 'call_1', name: 'get_weather', input: { city: 'BA' } },
            { id: 'call_2', name: 'get_time', input: {} },
        ]);
    });
});
