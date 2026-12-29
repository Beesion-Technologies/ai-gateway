// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Conversation memory extension: body `memory` or X-Session-Id headers reach llmCall/llmStream
// as request.memory on every chat route; /me/conversations lists the caller's sessions.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const RESPONSE = { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };

describe('conversation memory routes', () => {
    let adapter, base, ai, logSpy;
    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmCall: jest.fn(async () => RESPONSE),
            llmStream: jest.fn(async () => (async function* () { yield { type: 'done', response: RESPONSE }; })()),
            llmResolveModel: jest.fn(async (model) => ({ id: model, adapterId: 'X', providerModel: model, type: 'chat' })),
            memoryMySessions: jest.fn(async () => [{ sessionId: 's1', messages: 4 }]),
            memoryDeleteMySession: jest.fn(async (id) => ({ sessionId: id, deleted: true })),
            conversationMemory: {},
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });

    const msgs = [{ role: 'user', content: 'hola' }];
    test.each([
        ['/v1/chat/completions', { model: 'm', messages: msgs }],
        ['/v1/messages', { model: 'm', messages: msgs, max_tokens: 5 }],
        ['/v1/responses', { model: 'm', input: 'hola' }],
        ['/llm/call', { llm: { id: 'X', model: 'm' }, messages: msgs }],
    ])('%s: headers and body extension', async (path, body) => {
        ai.llmCall.mockClear();
        let res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'conv-1', 'x-parent-session-id': 'p-1', 'x-memory-top-k': '6' }, body: JSON.stringify(body) });
        await res.text();
        expect(res.status).toBe(200);
        expect(ai.llmCall.mock.calls[0][0].memory).toEqual({ sessionId: 'conv-1', parentSessionId: 'p-1', topK: 6 });
        res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, memory: { sessionId: 'conv-2' } }) });
        await res.text();
        expect(res.status).toBe(200);
        expect(ai.llmCall.mock.calls[1][0].memory).toEqual({ sessionId: 'conv-2' });
    });

    test('without the extension nothing is added', async () => {
        ai.llmCall.mockClear();
        await (await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: msgs }) })).text();
        expect(ai.llmCall.mock.calls[0][0].memory).toBeUndefined();
    });

    test('without conversation memory the headers only attribute the call (session tag); body session/internal pass', async () => {
        ai.llmCall.mockClear();
        const saved = ai.conversationMemory;
        delete ai.conversationMemory;
        try {
            await (await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'conv-1', 'x-parent-session-id': 'p-1' }, body: JSON.stringify({ model: 'm', messages: msgs, internal: true }) })).text();
            const req = ai.llmCall.mock.calls[0][0];
            expect(req.memory).toBeUndefined();
            expect(req.session).toEqual({ sessionId: 'conv-1', parentSessionId: 'p-1' });
            expect(req.internal).toBe(true);
            await (await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: msgs, max_tokens: 5, session: { sessionId: 's2' } }) })).text();
            expect(ai.llmCall.mock.calls[1][0].session).toEqual({ sessionId: 's2' });
        } finally {
            ai.conversationMemory = saved;
        }
    });

    test('GET/DELETE /me/conversations', async () => {
        expect(await (await fetch(`${base}/me/conversations`)).json()).toEqual([{ sessionId: 's1', messages: 4 }]);
        expect(await (await fetch(`${base}/me/conversations/s1`, { method: 'DELETE' })).json()).toEqual({ sessionId: 's1', deleted: true });
    });
});

describe('AiGateway facade without conversation memory', () => {
    const AiGateway = require('../../../application/facade/AiGateway');
    const gateway = (conversationMemory) => Object.assign(Object.create(AiGateway.prototype), {
        conversationMemory,
        _orchestrator: { llmCall: jest.fn(async () => RESPONSE), llmStream: jest.fn(async () => (async function* () {})()) },
    });
    const req = (extra) => ({ llm: { id: 'X', model: 'm' }, messages: [{ role: 'user', content: 'hi' }], ...extra });

    test('a body `memory` → 404 MEMORY_NOT_CONFIGURED, before the provider (llmCall and llmStream)', async () => {
        const gw = gateway(undefined);
        await expect(gw.llmCall(req({ memory: { sessionId: 's' } }))).rejects.toMatchObject({ httpStatus: 404, code: 'MEMORY_NOT_CONFIGURED' });
        await expect(gw.llmStream(req({ memory: { sessionId: 's' } }))).rejects.toMatchObject({ httpStatus: 404, code: 'MEMORY_NOT_CONFIGURED' });
        expect(gw._orchestrator.llmCall).not.toHaveBeenCalled();
        expect(gw._orchestrator.llmStream).not.toHaveBeenCalled();
    });

    test('the session tag alone (what X-Session-Id becomes without memory) goes through', async () => {
        const gw = gateway(undefined);
        await expect(gw.llmCall(req({ session: { sessionId: 's' } }))).resolves.toBe(RESPONSE);
        await expect(gw.llmCall(req({ memory: null }))).resolves.toBe(RESPONSE);
        await expect(gateway({}).llmCall(req({ memory: { sessionId: 's' } }))).resolves.toBe(RESPONSE);
    });
});
