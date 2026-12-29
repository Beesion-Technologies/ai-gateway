// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// End to end over real HTTP, in process:
//   consumer ──HTTP──▶ AiGatewayHttpAdapter ──▶ McpGateway ──HTTP+SSE (MCP SDK)──▶
//   McpServerHttpSseAdapter ──▶ McpRestServer ──HTTP──▶ fake REST API
// The consumer's bearer must reach the REST API (as `_meta.authorization` on the
// MCP hop), and the REST API's error must come back to the consumer with the
// same status (as `_meta.upstream` on the MCP hop).
const http = require('http');

const AiGatewayHttpAdapter    = require('./AiGatewayHttpAdapter');
const McpServerHttpSseAdapter = require('../mcpServer/McpServerHttpSseAdapter');
const McpHttpSseClient        = require('../../output/mcpClient/McpHttpSseClient');
const McpGateway              = require('../../../application/core/McpGateway');
const McpRestServer           = require('../../../../blz-mcp-restserver/application/McpRestServer');
const AuthResolver            = require('../../../../blz-mcp-restserver/application/helper/AuthResolver');

const GATEWAY_SVC_TOKEN = 'gateway-svc';   // gateway's own credential for the MCP REST Server

describe('E2E: consumer → AI Gateway → MCP REST Server → REST API', () => {
    let api, apiCalls, mcpAdapter, mcpClient, gatewayAdapter, gatewayUrl, spies;

    const listen = (server) => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

    beforeAll(async () => {
        spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));

        // ── fake REST API ────────────────────────────────────────────────────
        apiCalls = [];
        api = http.createServer((req, res) => {
            apiCalls.push(req.headers);
            const auth = req.headers.authorization;
            if (auth === 'Bearer good') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":1}'); return; }
            if (auth === 'Bearer boom') { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"message":"down"}'); return; }
            res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' });
            res.end('{"message":"token expired"}');
        });
        const apiPort = await listen(api);

        // ── MCP REST Server (its own auth only accepts the gateway's credential) ─
        const mcpRestServer = new McpRestServer({
            authResolver: new AuthResolver(),
            helpers: { resolveEnvDeep: o => o },
            authenticationService: { authenticate: async h => (h.authorization === `Bearer ${GATEWAY_SVC_TOKEN}`
                ? { valid: true, principal: { preferred_username: 'ai-gateway' } } : { valid: false, reason: 'Unauthorized' }) },
            trustedCallerUsernames: ['ai-gateway']   // only the gateway may forward the user's token
        });
        mcpRestServer.getService = async () => ({ name: 'api', baseUrl: `http://127.0.0.1:${apiPort}`, auth: { type: 'bearer' } });
        mcpRestServer._getTransformers = async () => ({
            buildRequest: async () => ({ method: 'GET', path: '/users/1', query: {}, headers: {} }),
            transformErrorResponse: () => null,
            transformResponse: async (name, data) => data
        });
        mcpAdapter = new McpServerHttpSseAdapter({ mcpServer: mcpRestServer, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await mcpAdapter.start();
        const mcpPort = mcpAdapter._httpServer.address().port;

        // ── AI Gateway side ──────────────────────────────────────────────────
        mcpClient = new McpHttpSseClient({ url: `http://127.0.0.1:${mcpPort}`, headers: { Authorization: `Bearer ${GATEWAY_SVC_TOKEN}` }, timeout: 5000 });
        await mcpClient.connect();
        const connection = { name: 'api', prefix: 'api__', transport: 'httpsse', propagateAuth: true };
        const mcpGateway = new McpGateway(
            { getConnection: async () => connection, getClient: async () => mcpClient },
            { getTool: async () => ({ name: 'api__getUser', annotations: { connection: 'api' }, inputSchema: {} }) },
            {}
        );
        mcpGateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
        gatewayAdapter = new AiGatewayHttpAdapter({
            aiGateway: { mcpCallTool: (name, args, metadata) => mcpGateway.callTool(name, args, metadata) },
            port: 0, host: '127.0.0.1', swaggerEnabled: false,
            authenticationService: { authenticate: async h => h.authorization?.startsWith('Bearer ')
                ? { valid: true, principal: { preferred_username: 'jdoe', roles: [] } }
                : { valid: false, reason: 'Unauthorized' } }
        });
        await gatewayAdapter.start();
        gatewayUrl = `http://127.0.0.1:${gatewayAdapter._server.info.port}`;
    });

    afterAll(async () => {
        await gatewayAdapter?.stop();
        await mcpClient?.close();
        mcpAdapter?._httpServer?.closeAllConnections?.();
        await mcpAdapter?.stop();
        api.closeAllConnections?.();
        await new Promise(r => api.close(r));
        spies.forEach(s => s.mockRestore());
    });

    beforeEach(() => { apiCalls.length = 0; });

    const callTool = (token) => fetch(`${gatewayUrl}/mcp/tools/api__getUser/call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ arguments: {} })
    });

    test('the consumer token reaches the REST API — and only that one', async () => {
        const res = await callTool('good');

        expect(res.status).toBe(200);
        expect((await res.json()).content[0].text).toBe('{"id":1}');
        expect(apiCalls).toHaveLength(1);
        expect(apiCalls[0].authorization).toBe('Bearer good');   // not the gateway's own credential
    });

    test('REST API 401 → consumer gets 401 + WWW-Authenticate, so it can refresh and retry', async () => {
        const res = await callTool('expired');

        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        const body = await res.json();
        expect(body).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', isError: true, upstream: { status: 401, source: 'backend', tool: 'api__getUser' } });
        expect(body.error).toContain('token expired');

        // the retry with a refreshed token goes through
        expect((await callTool('good')).status).toBe(200);
    });

    test('any other REST API status is propagated the same way', async () => {
        const res = await callTool('boom');
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({ code: 'UPSTREAM_ERROR', upstream: { status: 500, source: 'backend' } });
    });
});
