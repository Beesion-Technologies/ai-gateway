// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// The Responses API endpoint, with the official `openai` SDK as the client.
const OpenAI = require('openai');
const OpenAiResponses = require('./OpenAiResponses');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');

describe('OpenAiResponses.toLlmRequest', () => {
    test('instructions, string input and sampling', () => {
        const out = OpenAiResponses.toLlmRequest({ model: 'm', instructions: 'Sé breve.', input: 'hola', max_output_tokens: 50, temperature: 0.1, store: false, metadata: { a: '1' } });
        expect(out.request).toEqual({ llm: { model: 'm', maxTokens: 50, temperature: 0.1 }, messages: [{ role: 'system', content: 'Sé breve.' }, { role: 'user', content: 'hola' }] });
        expect(out.echo).toMatchObject({ instructions: 'Sé breve.', max_output_tokens: 50, metadata: { a: '1' } });
    });

    test('a tool round trip in input items; parallel calls grouped in one assistant message', () => {
        const { request } = OpenAiResponses.toLlmRequest({
            model: 'm',
            tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' }, strict: true }],
            tool_choice: { type: 'function', name: 'get_weather' },
            input: [
                { role: 'developer', content: 'reglas' },
                { role: 'user', content: [{ type: 'input_text', text: '¿clima?' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] },
                { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"BA"}' },
                { type: 'function_call', call_id: 'c2', name: 'get_weather', arguments: '{"city":"MVD"}' },
                { type: 'function_call_output', call_id: 'c1', output: 'soleado' },
                { type: 'function_call_output', call_id: 'c2', output: { temp: 20 } },
                { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Soleado.' }] },
            ],
        });
        expect(request.tools).toEqual([{ type: 'function', function: { name: 'get_weather', description: '', parameters: { type: 'object' }, strict: true } }]);
        expect(request.tool_choice).toEqual({ type: 'function', function: { name: 'get_weather' } });
        expect(request.messages).toEqual([
            { role: 'system', content: 'reglas' },
            { role: 'user', content: [{ type: 'text', text: '¿clima?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
            { role: 'assistant', content: null, tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"BA"}' } },
                { id: 'c2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"MVD"}' } },
            ] },
            { role: 'tool', tool_call_id: 'c1', content: 'soleado' },
            { role: 'tool', tool_call_id: 'c2', content: '{"temp":20}' },
            { role: 'assistant', content: 'Soleado.' },
        ]);
    });

    test.each([
        [{ input: 'x' }, 'missing_required_parameter'],
        [{ model: 'm', input: 'x', previous_response_id: 'resp_1' }, 'unsupported_parameter'],
        [{ model: 'm', input: 'x', store: true }, 'unsupported_parameter'],
        [{ model: 'm', input: 'x', tools: [{ type: 'web_search' }] }, 'unsupported_tool'],
        [{ model: 'm', input: 'x', reasoning: { effort: 'high' } }, 'unsupported_parameter'],
        [{ model: 'm', input: 'x', text: { format: { type: 'json_schema' } } }, 'invalid_value'],   // no name/schema
        [{ model: 'm', input: 'x', text: { format: { type: 'grammar' } } }, 'unsupported_parameter'],
        [{ model: 'm', input: [{ type: 'reasoning' }] }, 'unsupported_content'],
        [{ model: 'm', input: [] }, 'invalid_value'],
    ])('rejects %j with 400 %s', (body, code) => {
        expect(() => OpenAiResponses.toLlmRequest(body)).toThrow(expect.objectContaining({ httpStatus: 400, code }));
    });
});

describe('/v1/responses with the openai SDK', () => {
    const USAGE = { inputTokens: 4, outputTokens: 2, cacheReadTokens: 10, cacheWriteTokens: 0 };
    let adapter, ai, client, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmResolveModel: jest.fn(async (model) => (model === 'gpt-x' ? { id: model, adapterId: 'OpenAI', providerModel: model, type: 'chat' } : Promise.reject(Object.assign(new Error('no model'), { httpStatus: 404, code: 'model_not_found' })))),
            llmCall: jest.fn(async () => ({ message: 'Consulto.', toolCalls: [{ id: 'call_1', name: 'get_weather', input: { city: 'BA' } }], stopReason: 'tool_use', usage: USAGE })),
            llmStream: jest.fn(async () => (async function* () {
                yield { type: 'text', text: 'Hola ' };
                yield { type: 'text', text: 'mundo' };
                yield { type: 'done', response: { message: 'Hola mundo', toolCalls: [{ id: 'call_2', name: 'f', input: { a: 1 } }], stopReason: 'tool_use', usage: USAGE } };
            })()),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        client = new OpenAI({ apiKey: 'k', baseURL: `http://127.0.0.1:${adapter._server.info.port}/v1`, maxRetries: 0 });
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    test('responses.create — output items, output_text helper, usage with cached tokens, route openai.responses', async () => {
        const r = await client.responses.create({ model: 'gpt-x', input: '¿clima en BA?', store: false });
        expect(r.object).toBe('response');
        expect(r.id).toMatch(/^resp_/);
        expect(r.status).toBe('completed');
        expect(r.output_text).toBe('Consulto.');
        expect(r.output.map(o => o.type)).toEqual(['message', 'function_call']);
        expect(r.output[1]).toMatchObject({ call_id: 'call_1', name: 'get_weather', arguments: '{"city":"BA"}' });
        expect(r.usage).toEqual({ input_tokens: 14, input_tokens_details: { cached_tokens: 10 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 16 });
        expect(ai.llmCall.mock.calls[0][2]).toMatchObject({ route: 'openai.responses' });
    });

    test('responses.stream — the SDK reassembles text deltas and function calls (finalResponse)', async () => {
        const stream = client.responses.stream({ model: 'gpt-x', input: 'hola' });
        const deltas = [];
        stream.on('response.output_text.delta', (e) => deltas.push(e.delta));
        const final = await stream.finalResponse();
        expect(deltas).toEqual(['Hola ', 'mundo']);
        expect(final.output_text).toBe('Hola mundo');
        expect(final.output.find(o => o.type === 'function_call')).toMatchObject({ call_id: 'call_2', arguments: '{"a":1}' });
        expect(final.usage.total_tokens).toBe(16);
    });

    test('errors in OpenAI format: unknown model 404, previous_response_id 400', async () => {
        await expect(client.responses.create({ model: 'nope', input: 'x' })).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
        await expect(client.responses.create({ model: 'gpt-x', input: 'x', previous_response_id: 'resp_1' })).rejects.toMatchObject({ status: 400, code: 'unsupported_parameter' });
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('an error after the stream started reaches the client as an error event', async () => {
        ai.llmStream.mockResolvedValueOnce((async function* () {
            yield { type: 'text', text: 'Ho' };
            throw Object.assign(new Error('provider went away'), { httpStatus: 502, code: 'PROVIDER_ERROR' });
        })());
        const stream = client.responses.stream({ model: 'gpt-x', input: 'x' });
        await expect(stream.finalResponse()).rejects.toThrow(/provider went away/);
    });
});
