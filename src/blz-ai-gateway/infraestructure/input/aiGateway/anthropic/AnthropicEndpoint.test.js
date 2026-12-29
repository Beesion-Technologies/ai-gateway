// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// The Anthropic Messages endpoint, exercised with the official `@anthropic-ai/sdk`
// as the client: if the SDK works against it unchanged, any Anthropic client can.
const AnthropicSdk = require('@anthropic-ai/sdk');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');

const KEY = 'gw-user-key';
const auth = { authenticate: async (headers) => headers['x-api-key'] === KEY
    ? { valid: true, principal: { sub: 'jdoe', roles: [] } }
    : { valid: false, reason: 'Unauthorized: invalid API key' } };

const MODELS = [
    { id: 'claude-sonnet-4-6', adapterId: 'Claude', providerModel: 'claude-sonnet-4-6', type: 'chat' },
    { id: 'gpt-4o-mini', adapterId: 'OpenAI', providerModel: 'gpt-4o-mini', type: 'chat' },
    { id: 'text-embedding-3-small', adapterId: 'OpenAI', providerModel: 'text-embedding-3-small', type: 'embedding' },
];
const USAGE = { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };

function fakeAi() {
    return {
        llmCall: jest.fn(async (request) => ({ message: `eco: ${request.messages.at(-1).content}`, toolCalls: [], stopReason: 'end_turn', usage: USAGE })),
        llmStream: jest.fn(async () => (async function* () {
            yield { type: 'text', text: 'Hola ' };
            yield { type: 'text', text: 'mundo' };
            yield { type: 'done', response: { message: 'Hola mundo', toolCalls: [{ id: 'call_1', name: 'get_weather', input: { city: 'BA' } }], stopReason: 'tool_use', usage: USAGE } };
        })()),
        llmResolveModel: jest.fn(async (model) => {
            const target = MODELS.find(m => m.id === model);
            if (!target) throw Object.assign(new Error(`The model "${model}" does not exist or you do not have access to it.`), { httpStatus: 404, code: 'model_not_found', param: 'model' });
            return target;
        }),
        llmListAllModels: jest.fn(async () => MODELS),
    };
}

describe('Anthropic Messages endpoint (/v1/messages)', () => {
    let adapter, ai, baseURL, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = fakeAi();
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        baseURL = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    const client = (apiKey = KEY) => new AnthropicSdk({ apiKey, baseURL, maxRetries: 0 });

    test('messages.create — the model picks the LLM (here an OpenAI one), identity from x-api-key', async () => {
        const msg = await client().messages.create({ model: 'gpt-4o-mini', max_tokens: 50, system: 'Sé breve.', messages: [{ role: 'user', content: 'hola' }] });

        expect(msg).toMatchObject({ type: 'message', role: 'assistant', model: 'gpt-4o-mini', content: [{ type: 'text', text: 'eco: hola' }], stop_reason: 'end_turn' });
        expect(msg.id).toMatch(/^msg_/);
        expect(msg.usage).toMatchObject({ input_tokens: 4, output_tokens: 2 });
        const [request, metadata, options] = ai.llmCall.mock.calls[0];
        expect(options).toMatchObject({ route: 'anthropic.messages', cache: { mode: 'use' } });
        expect(request.llm).toEqual({ id: 'OpenAI', model: 'gpt-4o-mini', maxTokens: 50 });
        expect(request.messages[0]).toEqual({ role: 'system', content: 'Sé breve.' });
        expect(metadata.origin.username).toBe('jdoe');
    });

    test('stream: true — the SDK reassembles text and tool_use blocks (finalMessage)', async () => {
        const stream = client().messages.stream({ model: 'claude-sonnet-4-6', max_tokens: 50, messages: [{ role: 'user', content: '¿clima?' }],
            tools: [{ name: 'get_weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }] });
        const texts = [];
        stream.on('text', (t) => texts.push(t));
        const msg = await stream.finalMessage();

        expect(texts).toEqual(['Hola ', 'mundo']);
        expect(msg.content).toEqual([
            { type: 'text', text: 'Hola mundo' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'BA' } },
        ]);
        expect(msg.stop_reason).toBe('tool_use');
        expect(msg.usage).toMatchObject({ input_tokens: 4, output_tokens: 2 });
    });

    test('count_tokens — local estimate, no LLM call', async () => {
        const r = await client().messages.countTokens({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'x'.repeat(400) }] });
        expect(r.input_tokens).toBeGreaterThanOrEqual(100);
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('wrong key → 401 AuthenticationError in Anthropic error format', async () => {
        const err = await client('nope').messages.create({ model: 'gpt-4o-mini', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
        expect(err).toBeInstanceOf(AnthropicSdk.AuthenticationError);
        expect(err.error).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized: invalid API key' } });
    });

    test('unknown model or an embedding model → 404 NotFoundError, before any LLM call', async () => {
        for (const model of ['nope', 'text-embedding-3-small']) {
            const err = await client().messages.create({ model, max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
            expect(err).toBeInstanceOf(AnthropicSdk.NotFoundError);
            expect(err.error.error.type).toBe('not_found_error');
        }
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('gateway rejections keep their status, type and Retry-After (budget, quota)', async () => {
        ai.llmCall.mockRejectedValueOnce(Object.assign(new Error('Budget exceeded'), { httpStatus: 402, code: 'BUDGET_EXCEEDED' }));
        let err = await client().messages.create({ model: 'gpt-4o-mini', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
        expect(err.status).toBe(402);
        expect(err.error.error).toEqual({ type: 'billing_error', message: 'Budget exceeded', code: 'BUDGET_EXCEEDED' });

        ai.llmStream.mockRejectedValueOnce(Object.assign(new Error('Quota exceeded'), { httpStatus: 429, code: 'QUOTA_EXCEEDED', headers: { 'Retry-After': '9' } }));
        err = await client().messages.create({ model: 'gpt-4o-mini', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
        expect(err).toBeInstanceOf(AnthropicSdk.RateLimitError);
        expect(err.headers.get('retry-after')).toBe('9');
    });

    test('an error after the stream started reaches the client as a stream error', async () => {
        ai.llmStream.mockResolvedValueOnce((async function* () {
            yield { type: 'text', text: 'Ho' };
            throw Object.assign(new Error('provider went away'), { httpStatus: 502, code: 'PROVIDER_ERROR' });
        })());
        const stream = client().messages.stream({ model: 'gpt-4o-mini', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] });
        await expect(stream.finalMessage()).rejects.toThrow(/provider went away/);
    });

    test('unsupported parameters → 400 invalid_request_error, not silently ignored', async () => {
        const err = await client().messages.create({ model: 'gpt-4o-mini', max_tokens: 5, top_k: 3, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
        expect(err).toBeInstanceOf(AnthropicSdk.BadRequestError);
        expect(err.error.error).toMatchObject({ type: 'invalid_request_error', code: 'unsupported_parameter' });
    });
});
