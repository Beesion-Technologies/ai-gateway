// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Runtime LLM model routes (PUT/DELETE /llm/providers/{id}/models/{model}), over the real hapi server.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const TOKEN = 'jwt-of-admin';
const auth = { authenticate: async (headers) => headers.authorization === `Bearer ${TOKEN}`
    ? { valid: true, principal: { preferred_username: 'admin', roles: ['gateway-admin'] } }
    : { valid: false, reason: 'Unauthorized' } };

describe('LLM model routes', () => {
    let adapter, ai, base, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmSaveModel: jest.fn(async (adapterId, id, model) => {
                if (id === 'claude-sonnet-4-6') throw Object.assign(new Error('declared in the card'), { httpStatus: 409, code: 'LLM_MODEL_IN_CARD' });
                return { id, adapterId, ...model };
            }),
            llmDeleteModel: jest.fn(async (adapterId, id) => ({ id, adapterId })),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    const call = (method, path, body) => fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });

    test('PUT adds a model — the id may contain "/" — with the caller metadata', async () => {
        const res = await call('PUT', '/llm/providers/OpenRouter/models/OpenRouter/llama-3.3-70b', { name: 'Llama' });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ id: 'OpenRouter/llama-3.3-70b', adapterId: 'OpenRouter', name: 'Llama' });
        const [adapterId, id, model, metadata] = ai.llmSaveModel.mock.calls[0];
        expect([adapterId, id, model]).toEqual(['OpenRouter', 'OpenRouter/llama-3.3-70b', { name: 'Llama' }]);
        expect(metadata.origin.username).toBe('admin');
    });

    test('errors keep their status and code (409 card model)', async () => {
        const res = await call('PUT', '/llm/providers/Claude/models/claude-sonnet-4-6', {});
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('LLM_MODEL_IN_CARD');
    });

    test('DELETE removes a model', async () => {
        const res = await call('DELETE', '/llm/providers/Claude/models/claude-x');
        expect(res.status).toBe(200);
        expect(ai.llmDeleteModel.mock.calls[0].slice(0, 2)).toEqual(['Claude', 'claude-x']);
    });
});
