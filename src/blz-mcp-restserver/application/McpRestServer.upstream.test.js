// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpRestServer = require('./McpRestServer');
const AuthResolver  = require('./helper/AuthResolver');

// Upstream status propagation: a non-2xx from the backend REST API (with no
// errorMapping) comes back as an error result carrying `_meta.upstream`, which
// the gateway turns into the same HTTP status for its own consumer.
describe('McpRestServer.callTool — upstream status', () => {
    function server({ response, error, serviceAuth = null }) {
        const s = new McpRestServer({
            authResolver: new AuthResolver(),
            helpers: { resolveEnvDeep: o => o },
            // the MCP connection authenticated as 'gateway' is trusted to forward _meta.authorization
            authenticationService: { authenticate: async h => (h.authorization === 'Bearer gateway-svc'
                ? { valid: true, principal: { preferred_username: 'gateway' } } : { valid: true }) },
            trustedCallerUsernames: ['gateway']
        });
        s.getService = jest.fn(async () => ({ name: 'api', baseUrl: 'http://backend', auth: serviceAuth }));
        s._getTransformers = jest.fn(async () => ({
            buildRequest: async () => ({ method: 'GET', path: '/users/1', query: {}, headers: {} }),
            transformErrorResponse: () => null,
            transformResponse: async (name, d) => d
        }));
        s._client = {
            request: jest.fn(async () => {
                if (error) throw error;
                if (response.status >= 400) {
                    const e = new Error(`HTTP ${response.status}`);
                    e.response = response;
                    throw e;
                }
                return response;
            })
        };
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        return s;
    }
    afterEach(() => jest.restoreAllMocks());

    test('401 from the backend → _meta.upstream with status and WWW-Authenticate', async () => {
        const s = server({ response: { status: 401, data: { message: 'expired' }, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } } });
        const result = await s.callTool({ name: 'api__getUser', arguments: {} }, { headers: { authorization: 'Bearer old' } });
        expect(result.isError).toBe(true);
        expect(result._meta.upstream).toEqual({ status: 401, source: 'backend', wwwAuthenticate: 'Bearer error="invalid_token"' });
    });

    test('500 from the backend → _meta.upstream.status 500', async () => {
        const s = server({ response: { status: 500, data: 'boom', headers: {} } });
        const result = await s.callTool({ name: 'api__getUser', arguments: {} });
        expect(result._meta.upstream).toEqual({ status: 500, source: 'backend' });
    });

    test('no credentials for a bearer-protected service → 401 from mcp-rest-server', async () => {
        const s = server({ response: { status: 200, data: {} }, serviceAuth: { type: 'bearer' } });
        const result = await s.callTool({ name: 'api__getUser', arguments: {} });
        expect(result._meta.upstream).toEqual({ status: 401, source: 'mcp-rest-server' });
    });

    test('backend unreachable → 502; timeout → 504', async () => {
        const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        expect((await server({ error: refused }).callTool({ name: 'api__getUser', arguments: {} }))._meta.upstream.status).toBe(502);
        const timeout = Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
        expect((await server({ error: timeout }).callTool({ name: 'api__getUser', arguments: {} }))._meta.upstream.status).toBe(504);
    });

    test('2xx → plain result, no _meta', async () => {
        const s = server({ response: { status: 200, data: { id: 1 } } });
        const result = await s.callTool({ name: 'api__getUser', arguments: {} });
        expect(result).toEqual({ content: [{ type: 'text', text: '{"id":1}' }] });
    });

    test('_meta.authorization reaches the backend as the only Authorization header', async () => {
        const s = server({ response: { status: 200, data: { id: 1 } } });
        await s.callTool(
            { name: 'api__getUser', arguments: {}, _meta: { authorization: 'Bearer user-tok' } },
            { headers: { authorization: 'Bearer gateway-svc' } }   // SSE session headers (gateway's own credential)
        );
        const sent = s._client.request.mock.calls[0][0].headers;
        const auth = Object.entries(sent).filter(([k]) => k.toLowerCase() === 'authorization');
        expect(auth).toEqual([['Authorization', 'Bearer user-tok']]);
    });

    describe('the transport\'s own static credential never reaches the backend', () => {
        test('authentication: local apikey → its header is stripped, the rest passes through', async () => {
            const s = server({ response: { status: 200, data: {} } });
            s._authenticationService.credentialHeaders = ['x-mcp-api-key'];
            await s.callTool({ name: 'api__getUser', arguments: {} }, { headers: { 'X-Mcp-Api-Key': 'secret', 'x-tenant': 't1' } });
            const sent = s._client.request.mock.calls[0][0].headers;
            expect(Object.keys(sent).map(k => k.toLowerCase())).not.toContain('x-mcp-api-key');
            expect(sent['x-tenant']).toBe('t1');
        });

        test('authentication: local bearer → its Authorization is not used as Auth B', async () => {
            const s = server({ response: { status: 200, data: {} }, serviceAuth: { type: 'bearer', token: 'service-static' } });
            s._authenticationService.credentialHeaders = ['authorization'];
            await s.callTool({ name: 'api__getUser', arguments: {} }, { headers: { authorization: 'Bearer mcp-secret' } });
            expect(s._client.request.mock.calls[0][0].headers.Authorization).toBe('Bearer service-static');
        });
    });

    describe('_meta.authorization only from a trusted caller', () => {
        const sentAuth = async (s, headers) => {
            await s.callTool({ name: 'api__getUser', arguments: {}, _meta: { authorization: 'Bearer user-tok' } }, { headers });
            return s._client.request.mock.calls[0][0].headers.Authorization;
        };

        test('an MCP client not in trustedCallerUsernames cannot replace the service credential', async () => {
            const s = server({ response: { status: 200, data: {} }, serviceAuth: { type: 'bearer', token: 'service-static' } });
            expect(await sentAuth(s, {})).toBe('Bearer service-static');
            expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('_meta.authorization ignored'));
        });

        test('no trustedCallerUsernames configured → never honored, even for an authenticated caller', async () => {
            const s = server({ response: { status: 200, data: {} }, serviceAuth: { type: 'bearer', token: 'service-static' } });
            s._trustedCallerUsernames = [];
            expect(await sentAuth(s, { authorization: 'Bearer gateway-svc' })).toBe('Bearer gateway-svc');   // session header, as before
        });

        test('no authenticationService (open server) → never honored', async () => {
            const s = server({ response: { status: 200, data: {} }, serviceAuth: { type: 'bearer', token: 'service-static' } });
            s._authenticationService = null;
            expect(await sentAuth(s, {})).toBe('Bearer service-static');
        });
    });

    test('JSON-RPC tools/call keeps params._meta', async () => {
        const s = server({ response: { status: 200, data: {} } });
        s._requireSession = jest.fn(async () => {});
        s.touchSession = jest.fn(async () => {});
        const spy = jest.spyOn(s, 'callTool');
        await s._dispatch('tools/call', { name: 'api__getUser', arguments: {}, _meta: { authorization: 'Bearer t' } }, 'sid', {});
        expect(spy.mock.calls[0][0]._meta).toEqual({ authorization: 'Bearer t' });
    });
});
