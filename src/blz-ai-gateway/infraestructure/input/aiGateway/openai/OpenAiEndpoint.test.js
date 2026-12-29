// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// The OpenAI-compatible endpoint, exercised with the official `openai` SDK as
// the client: if the SDK can talk to it unchanged, any OpenAI client can.
const OpenAI = require('openai');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');
const SecurityPolicyViolationError = require('../../../../application/helper/secureData/SecurityPolicyViolationError');

const KEY = 'gw-user-key';
const auth = { authenticate: async (headers) => headers.authorization === `Bearer ${KEY}`
    ? { valid: true, principal: { sub: 'jdoe', roles: [] } }
    : { valid: false, reason: 'Unauthorized: invalid API key' } };

function fakeAi() {
    return {
        llmCall: jest.fn(async (request) => ({ message: `eco: ${request.messages.at(-1).content}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } })),
        llmStream: jest.fn(async () => (async function* () {
            yield { type: 'text', text: 'Hola ' };
            yield { type: 'text', text: 'mundo' };
            yield { type: 'done', response: { message: 'Hola mundo', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2 } } };
        })()),
        llmListAllModels: jest.fn(async () => MODELS.map(({ id, adapterId }) => ({ id, adapterId }))),
        llmResolveModel: jest.fn(async (model) => {
            const target = MODELS.find(m => m.id === model);
            if (!target) throw Object.assign(new Error(`The model "${model}" does not exist or you do not have access to it.`), { httpStatus: 404, code: 'model_not_found', param: 'model' });
            return target;
        }),
    };
}

// What AiGateway.llmResolveModel() would answer: the LLM of each model, and the model as its provider expects it.
const MODELS = [
    { id: 'claude-sonnet-4-6', adapterId: 'Claude', providerModel: 'claude-sonnet-4-6' },
    { id: 'gpt-4o-mini', adapterId: 'OpenAI', providerModel: 'gpt-4o-mini' },
    { id: 'OpenRouter/llama-3.3-70b', adapterId: 'OpenRouter', providerModel: 'llama-3.3-70b' },
    { id: 'm', adapterId: 'Claude', providerModel: 'm' },
];

describe('OpenAI-compatible endpoint (/v1/…)', () => {
    let adapter, ai, baseURL;
    let logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = fakeAi();
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        baseURL = `http://127.0.0.1:${adapter._server.info.port}/v1`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    const client = (apiKey = KEY) => new OpenAI({ apiKey, baseURL, maxRetries: 0 });

    test('chat.completions.create — LLM from the model, identity from the gateway key', async () => {
        const completion = await client().chat.completions.create({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hola' }], max_tokens: 50 });

        expect(completion.object).toBe('chat.completion');
        expect(completion.choices[0].message).toEqual({ role: 'assistant', content: 'eco: hola' });
        expect(completion.choices[0].finish_reason).toBe('stop');
        expect(completion.usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
        const [request, metadata] = ai.llmCall.mock.calls[0];
        expect(request.llm).toEqual({ id: 'Claude', model: 'claude-sonnet-4-6', maxTokens: 50 });
        expect(metadata.origin.username).toBe('jdoe');
        expect(ai.llmResolveModel).toHaveBeenCalledWith('claude-sonnet-4-6', metadata);
    });

    test('one base URL for every LLM: the model picks it; a prefixed model reaches its LLM without the prefix', async () => {
        await client().chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hola' }] });
        const completion = await client().chat.completions.create({ model: 'OpenRouter/llama-3.3-70b', messages: [{ role: 'user', content: 'hola' }] });

        expect(ai.llmCall.mock.calls[0][0].llm).toEqual({ id: 'OpenAI', model: 'gpt-4o-mini' });
        expect(ai.llmCall.mock.calls[1][0].llm).toEqual({ id: 'OpenRouter', model: 'llama-3.3-70b' });
        expect(completion.model).toBe('OpenRouter/llama-3.3-70b');
    });

    test('?debug=true — `gateway` extension with the Secure Data debug view; plain calls never ask for it', async () => {
        const secureDataDebug = { available: true, originalRequest: {}, protectedRequest: {}, providerResponse: {}, clientResponse: {} };
        const ACC = { username: 'jdoe', credentialId: 'ak_1', user: { requests: 4, costMicroUsd: 90, costUsd: 0.00009 }, apiKey: { requests: 2, costMicroUsd: 42, costUsd: 0.000042 } };
        ai.llmCall.mockResolvedValueOnce({ message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1 }, latency: 120, cost: { costUsd: 0.000021, costMicroUsd: 21, priceVersion: 'v1' }, accumulated: ACC, secureDataDebug });
        const res = await fetch(`${baseURL}/chat/completions?debug=true`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
            body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hola' }] }),
        });
        const completion = await res.json();

        expect(res.status).toBe(200);
        expect(completion.choices[0].message.content).toBe('ok');
        expect(completion.gateway).toEqual({ stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1 }, latency: 120, cost: { costUsd: 0.000021, costMicroUsd: 21, priceVersion: 'v1' }, accumulated: ACC, secureDataDebug });
        expect(ai.llmCall.mock.calls[0][2]).toMatchObject({ debug: true });

        await client().chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
        expect(ai.llmCall.mock.calls[1][2]).toMatchObject({ debug: false });
    });

    test('stream: true — SSE chunks the SDK reassembles, usage chunk, [DONE]', async () => {
        const stream = await client().chat.completions.create({
            model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hola' }], stream: true, stream_options: { include_usage: true },
        });
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);

        expect(chunks.map(c => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hola mundo');
        expect(chunks.at(-2).choices[0].finish_reason).toBe('stop');
        expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
        expect(new Set(chunks.map(c => c.id)).size).toBe(1);
        expect(ai.llmStream).toHaveBeenCalledTimes(1);
        expect(ai.llmStream.mock.calls[0][0].llm).toEqual({ id: 'Claude', model: 'claude-sonnet-4-6' });
    });

    test('stream helper (runner) also works: finalContent()', async () => {
        const runner = client().chat.completions.stream({ model: 'm', messages: [{ role: 'user', content: 'hola' }] });
        expect(await runner.finalContent()).toBe('Hola mundo');
    });

    test('X-Gateway-Cache: the mode reaches the gateway, the status comes back as a header (stream or not)', async () => {
        ai.llmCall.mockImplementationOnce(async (_r, _m, { cache }) => { cache.status = 'hit'; return { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: {} }; });
        const { response } = await client().chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, { headers: { 'X-Gateway-Cache': 'refresh' } }).withResponse();
        expect(ai.llmCall.mock.calls[0][2].cache.mode).toBe('refresh');
        expect(response.headers.get('x-gateway-cache')).toBe('hit');

        ai.llmStream.mockImplementationOnce(async (_r, _m, { cache }) => { cache.status = 'miss'; return (async function* () { yield { type: 'done', response: { message: '', toolCalls: [], stopReason: 'end_turn', usage: {} } }; })(); });
        const res = await fetch(`${baseURL}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'X-Gateway-Cache': 'nonsense' }, body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'x' }] }) });
        await res.text();
        expect(ai.llmStream.mock.calls[0][2].cache.mode).toBe('bypass'); // unknown value → bypass
        expect(res.headers.get('x-gateway-cache')).toBe('miss');

        await client().chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }] }).withResponse()
            .then(({ response: r }) => expect(r.headers.get('x-gateway-cache')).toBeNull()); // cache not applicable → no header
    });

    test('models.list — every model visible to the caller, owned_by its LLM', async () => {
        const models = [];
        for await (const m of client().models.list()) models.push(m);
        expect(models.map(m => [m.id, m.owned_by])).toEqual(MODELS.map(m => [m.id, m.adapterId]));
        expect(ai.llmListAllModels.mock.calls[0][0].origin.username).toBe('jdoe');
    });

    test('models.retrieve — also a model id with "/"; unknown → 404 NotFoundError', async () => {
        expect(await client().models.retrieve('OpenRouter/llama-3.3-70b')).toEqual({ id: 'OpenRouter/llama-3.3-70b', object: 'model', created: 0, owned_by: 'OpenRouter' });
        await expect(client().models.retrieve('no-existe')).rejects.toMatchObject({ status: 404, error: { code: 'model_not_found' } });
    });

    test('wrong key → 401 AuthenticationError, in OpenAI error format', async () => {
        await expect(client('wrong').chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }] }))
            .rejects.toMatchObject({ status: 401, error: { type: 'authentication_error', code: 'invalid_api_key' } });
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('a Secure Data BLOCK → 400 BadRequestError with its code (stream or not)', async () => {
        const blocked = new SecurityPolicyViolationError({ entities: ['CREDIT_CARD'] });
        ai.llmCall.mockRejectedValueOnce(blocked);
        ai.llmStream.mockRejectedValueOnce(blocked);
        const body = { model: 'm', messages: [{ role: 'user', content: 'tarjeta 4111 1111 1111 1111' }] };

        await expect(client().chat.completions.create(body)).rejects.toMatchObject({ status: 400, code: 'SENSITIVE_DATA_POLICY_VIOLATION' });
        await expect(client().chat.completions.create({ ...body, stream: true })).rejects.toMatchObject({ status: 400, code: 'SENSITIVE_DATA_POLICY_VIOLATION' });
    });

    test('an error after the stream started reaches the client as a stream error', async () => {
        ai.llmStream.mockResolvedValueOnce((async function* () {
            yield { type: 'text', text: 'Hola' };
            throw new SecurityPolicyViolationError({ entities: ['SECRET'], direction: 'output' });
        })());
        const stream = await client().chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true });
        const consume = async () => { for await (const _ of stream) { /* drain */ } };
        await expect(consume()).rejects.toThrow(/sensible|SECRET/);
    });

    test('an unknown model → 404 NotFoundError model_not_found, before any key lookup (stream or not)', async () => {
        const body = { model: 'no-existe', messages: [{ role: 'user', content: 'x' }] };
        await expect(client().chat.completions.create(body)).rejects.toMatchObject({ status: 404, error: { type: 'not_found_error', code: 'model_not_found', param: 'model' } });
        await expect(client().chat.completions.create({ ...body, stream: true })).rejects.toMatchObject({ status: 404, error: { code: 'model_not_found' } });
        expect(ai.llmCall).not.toHaveBeenCalled();
        expect(ai.llmStream).not.toHaveBeenCalled();
    });

    test('no model → 400 BadRequestError', async () => {
        await expect(client().chat.completions.create({ messages: [{ role: 'user', content: 'x' }] }))
            .rejects.toMatchObject({ status: 400, error: { param: 'model' } });
        expect(ai.llmResolveModel).not.toHaveBeenCalled();
    });

    test('the former /v1/{llm}/… routes no longer exist', async () => {
        const former = new OpenAI({ apiKey: KEY, baseURL: `${baseURL}/Claude`, maxRetries: 0 });
        await expect(former.chat.completions.create({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'x' }] }))
            .rejects.toMatchObject({ status: 404 });
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('unsupported parameters → 400, not silently ignored', async () => {
        await expect(client().chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'x' }], n: 2 }))
            .rejects.toMatchObject({ status: 400, error: { param: 'n', code: 'unsupported_parameter' } });
    });
});
