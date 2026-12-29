// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Personal API key routes: GET /me/apikey (the caller's own key, to call the
// gateway as an external system would) and POST .../users/{username}/apikey
// (generate/regenerate), over the real hapi server.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');

const TOKEN = 'jwt-of-jdoe';
const auth = { authenticate: async (headers) => headers.authorization === `Bearer ${TOKEN}`
    ? { valid: true, principal: { preferred_username: 'jdoe', roles: [] } }
    : { valid: false, reason: 'Unauthorized' } };

describe('Account personal API key routes', () => {
    let adapter, ai, base, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            accountMyApiKey: jest.fn(async (metadata) => ({ username: metadata.origin.username, accountId: 'a1', apikey: 'bz_us_jdoe' })),
            accountGenerateApiKey: jest.fn(async (accountId, username) => {
                if (username !== 'ana') throw Object.assign(new Error(`user ${username} not found in account ${accountId}`), { httpStatus: 404 });
                return { username, apikey: 'bz_us_new' };
            }),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    const call = (method, path, token = TOKEN) =>
        fetch(`${base}${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });

    test('GET /me/apikey returns the key of the authenticated user', async () => {
        const res = await call('GET', '/me/apikey');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ username: 'jdoe', accountId: 'a1', apikey: 'bz_us_jdoe' });
        expect(ai.accountMyApiKey.mock.calls[0][0].origin.username).toBe('jdoe');
    });

    test('GET /me/apikey without credentials is rejected before reaching the gateway', async () => {
        const res = await call('GET', '/me/apikey', null);

        expect(res.status).toBe(401);
        expect(ai.accountMyApiKey).not.toHaveBeenCalled();
    });

    test('POST /accounts/{accountId}/users/{username}/apikey generates a key; unknown user → 404', async () => {
        const res = await call('POST', '/accounts/a1/users/ana/apikey');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ username: 'ana', apikey: 'bz_us_new' });
        expect(ai.accountGenerateApiKey).toHaveBeenCalledWith('a1', 'ana', expect.objectContaining({ origin: expect.objectContaining({ username: 'jdoe' }) }));

        expect((await call('POST', '/accounts/a1/users/nobody/apikey')).status).toBe(404);
    });

    test('CORS preflight allows X-Api-Key, so a browser can call like an external system', async () => {
        const res = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS', headers: {
            Origin: 'https://management.example', 'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type,x-api-key',
        } });

        expect(res.status).toBe(200);
        expect(res.headers.get('access-control-allow-headers').toLowerCase()).toContain('x-api-key');
    });
});
