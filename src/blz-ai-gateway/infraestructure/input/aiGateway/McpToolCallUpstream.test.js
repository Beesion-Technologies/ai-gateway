// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// POST /mcp/tools/{toolName}/call over the real hapi server: the caller's
// bearer reaches AiGateway.mcpCallTool (non-enumerable), and an upstream error
// (e.g. 401 from the backend REST API) comes back with the same status and
// WWW-Authenticate, so the client can refresh its token and call again.
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');
const UpstreamError        = require('../../../application/helper/UpstreamError');
const CallerCredentials    = require('../../../application/helper/CallerCredentials');

const auth = { authenticate: async (headers) => headers.authorization?.startsWith('Bearer ')
    ? { valid: true, principal: { preferred_username: 'jdoe', roles: ['reader'] } }
    : { valid: false, reason: 'Unauthorized' } };

describe('POST /mcp/tools/{toolName}/call — bearer and upstream errors', () => {
    let adapter, ai, base, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = { mcpCallTool: jest.fn() };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    const call = () => fetch(`${base}/mcp/tools/api__getUser/call`, {
        method: 'POST',
        headers: { Authorization: 'Bearer user-tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ arguments: { id: '1' } })
    });

    test('the caller bearer reaches mcpCallTool, hidden from serialization', async () => {
        ai.mcpCallTool.mockResolvedValue({ content: [] });
        const res = await call();
        expect(res.status).toBe(200);
        const metadata = ai.mcpCallTool.mock.calls[0][2];
        expect(CallerCredentials.getBearer(metadata)).toBe('user-tok');
        expect(JSON.stringify(metadata)).not.toContain('user-tok');
    });

    test('upstream 401 → HTTP 401 with WWW-Authenticate and upstream details', async () => {
        ai.mcpCallTool.mockRejectedValue(new UpstreamError(
            { status: 401, source: 'backend', tool: 'api__getUser', wwwAuthenticate: 'Bearer error="invalid_token"' },
            { message: 'HTTP 401: token expired' }
        ));
        const res = await call();
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expect(await res.json()).toMatchObject({
            error: 'HTTP 401: token expired', code: 'UPSTREAM_UNAUTHORIZED', isError: true,
            upstream: { status: 401, source: 'backend', tool: 'api__getUser' }
        });
    });

    test('any other upstream status is propagated as-is', async () => {
        ai.mcpCallTool.mockRejectedValue(new UpstreamError({ status: 404, source: 'backend', tool: 'api__getUser' }));
        const res = await call();
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe('UPSTREAM_ERROR');
    });
});
