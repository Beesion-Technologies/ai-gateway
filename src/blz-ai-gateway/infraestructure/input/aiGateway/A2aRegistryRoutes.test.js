// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// A2A registry routes (refresh, publish, unregister, legacy register), over the real hapi server.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const TOKEN = 'jwt-of-agent-server';
const auth = { authenticate: async (headers) => headers.authorization === `Bearer ${TOKEN}`
    ? { valid: true, principal: { preferred_username: 'blz-agent-server', roles: [] } }
    : { valid: false, reason: 'Unauthorized' } };

describe('A2A registry routes', () => {
    let adapter, ai, base, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            a2aRefreshConnection: jest.fn(async (name) => {
                if (name === 'old') throw Object.assign(new Error('no catalog'), { httpStatus: 501, code: 'A2A_CATALOG_UNSUPPORTED' });
                return { connection: name, registered: ['a'], removed: [], failed: [] };
            }),
            a2aPublishAgents: jest.fn(async (name, update) => ({ connection: name, registered: update.agents ?? [], removed: [], failed: [] })),
            a2aUnregister: jest.fn(async (name) => ({ name, removed: true })),
            a2aRegister: jest.fn(async () => undefined),
            a2aGetCard: jest.fn(async (name) => ({ name })),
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

    test('POST /a2a/connections/{name}/refresh refreshes that connection with the caller metadata', async () => {
        const res = await call('POST', '/a2a/connections/blz-agent-server/refresh');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ connection: 'blz-agent-server', registered: ['a'], removed: [], failed: [] });
        const [name, metadata] = ai.a2aRefreshConnection.mock.calls[0];
        expect(name).toBe('blz-agent-server');
        expect(metadata.origin.username).toBe('blz-agent-server');
    });

    test('refresh keeps the error status and code (501 no catalog)', async () => {
        const res = await call('POST', '/a2a/connections/old/refresh');
        expect(res.status).toBe(501);
        expect(await res.json()).toMatchObject({ code: 'A2A_CATALOG_UNSUPPORTED' });
    });

    test('POST /a2a/agents/publish passes the connection, the update and the caller', async () => {
        const res = await call('POST', '/a2a/agents/publish', { connectionName: 'blz-agent-server', agents: ['a'], replace: true });

        expect(res.status).toBe(200);
        const [name, update, metadata] = ai.a2aPublishAgents.mock.calls[0];
        expect(name).toBe('blz-agent-server');
        expect(update).toMatchObject({ agents: ['a'], replace: true });
        expect(metadata.origin.username).toBe('blz-agent-server');
    });

    test('DELETE /a2a/agents/{name} unregisters; GET of the same path still reads the card', async () => {
        const del = await call('DELETE', '/a2a/agents/chatAgent');
        expect(del.status).toBe(200);
        expect(await del.json()).toEqual({ name: 'chatAgent', removed: true });
        expect(ai.a2aUnregister.mock.calls[0][1].origin.username).toBe('blz-agent-server');

        const get = await call('GET', '/a2a/agents/chatAgent');
        expect(get.status).toBe(200);
        expect(ai.a2aGetCard).toHaveBeenCalledWith('chatAgent', expect.any(Object));
    });

    test('the legacy per-connection register route now carries the caller metadata (audit actor)', async () => {
        const res = await call('POST', '/a2a/connections/blz-agent-server/agents/register', { name: 'a' });
        expect(res.status).toBe(201);
        expect(ai.a2aRegister.mock.calls[0][2].origin.username).toBe('blz-agent-server');
    });
});
