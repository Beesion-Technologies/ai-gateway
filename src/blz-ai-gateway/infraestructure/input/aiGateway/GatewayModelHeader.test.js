// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// X-Gateway-Model / X-Gateway-Provider: the model that actually answered reaches the
// client as response headers on every chat route (streamed or not), while the body
// keeps the model that was asked for.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const RESPONSE = { message: 'hola', toolCalls: [], stopReason: 'end_turn', usage: USAGE };
// What the pipeline reports after a virtual model `smart` fell back to b-big.
const fill = (served) => Object.assign(served ?? {}, { model: 'b-big', provider: 'B', requestedModel: 'smart', fallbackFrom: 'a-big', downgradedFrom: null });

describe('X-Gateway-Model response header', () => {
    let adapter, base, ai, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmCall: jest.fn(async (_req, _md, { served } = {}) => { fill(served); return RESPONSE; }),
            llmStream: jest.fn(async (_req, _md, { served } = {}) => {
                fill(served);
                return (async function* () { yield { type: 'text', text: 'hola' }; yield { type: 'done', response: RESPONSE }; })();
            }),
            llmResolveModel: jest.fn(async (model) => ({ id: model, adapterId: 'gateway', providerModel: model, type: 'chat' })),
            llmListAllModels: jest.fn(async () => []),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });

    const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const chat = { model: 'smart', messages: [{ role: 'user', content: 'hola' }] };

    test.each([
        ['/v1/chat/completions', chat],
        ['/v1/chat/completions', { ...chat, stream: true }],
        ['/v1/messages', { ...chat, max_tokens: 10 }],
        ['/v1/messages', { ...chat, max_tokens: 10, stream: true }],
        ['/v1/responses', { model: 'smart', input: 'hola' }],
        ['/v1/responses', { model: 'smart', input: 'hola', stream: true }],
        ['/llm/call', { llm: { id: 'A', model: 'smart' }, messages: chat.messages }],
    ])('%s %j', async (path, body) => {
        const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        const text = await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get('x-gateway-model')).toBe('b-big');
        expect(res.headers.get('x-gateway-provider')).toBe('B');
        if (path === '/v1/chat/completions' && !body.stream) expect(JSON.parse(text).model).toBe('smart'); // body keeps the requested model
    });

    test('no header when the call is rejected', async () => {
        ai.llmCall.mockImplementationOnce(async () => { throw Object.assign(new Error('quota'), { httpStatus: 429, code: 'QUOTA_EXCEEDED' }); });
        const res = await post('/v1/chat/completions', chat);
        expect(res.status).toBe(429);
        expect(res.headers.get('x-gateway-model')).toBeNull();
    });

    test('CORS exposes the gateway headers to browsers', async () => {
        const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://console.local' }, body: JSON.stringify(chat) });
        await res.text();
        const exposed = (res.headers.get('access-control-expose-headers') ?? '').toLowerCase();
        expect(exposed).toEqual(expect.stringContaining('x-gateway-model'));
        expect(exposed).toEqual(expect.stringContaining('x-gateway-cache'));
    });
});
