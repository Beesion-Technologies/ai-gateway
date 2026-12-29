// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// End to end over the WebSocket transport (gateway ──ws──▶ MCP REST server): the status the backend REST API answers must reach the
// gateway's consumer unchanged, so it can react (e.g. refresh an expired token).
//   consumer ──HTTP──▶ AiGatewayHttpAdapter ──▶ McpGateway ──WebSocket──▶
//   McpServerWebSocketAdapter ──▶ McpRestServer ──HTTP──▶ fake billing API
const fs   = require('fs');
const path = require('path');
const http = require('http');
const yaml = require('js-yaml');

const AiGatewayHttpAdapter      = require('./AiGatewayHttpAdapter');
const McpServerWebSocketAdapter = require('../mcpServer/McpServerWebSocketAdapter');
const McpWebSocketClient        = require('../../output/mcpClient/McpWebSocketClient');
const McpGateway                = require('../../../application/core/McpGateway');
const McpRestServer             = require('../../../../blz-mcp-restserver/application/McpRestServer');
const AuthResolver              = require('../../../../blz-mcp-restserver/application/helper/AuthResolver');

const CONFIG_DIR        = path.join(__dirname, 'testSupport');
const GATEWAY_SVC_TOKEN = 'gateway-svc';
const USER_TOKEN        = 'user-oauth-token';
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
const SVC_BASIC = basic('billing-svc', 'svc-pw');

describe('E2E over WebSocket: the backend status reaches the gateway consumer', () => {
    let api, apiCalls, mcpAdapter, mcpClient, gatewayAdapter, gatewayUrl, spies;
    const listen = (server) => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

    beforeAll(async () => {
        spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));

        // fake API: accepts the service's Basic or the user's bearer, else 401
        apiCalls = [];
        api = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                apiCalls.push({ url: req.url, authorization: req.headers.authorization });
                const auth = req.headers.authorization;
                if (auth === SVC_BASIC || auth === `Bearer ${USER_TOKEN}`) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{"apiVersion":"1","transactionId":"t","data":{"invoices":[]}}');
                    return;
                }
                const challenge = auth?.startsWith('Bearer ') ? 'Bearer error="invalid_token"' : 'Basic realm="api"';
                res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': challenge });
                res.end('{"error":"unauthorized"}');
            });
        });
        const apiPort = await listen(api);

        const swagger         = yaml.load(fs.readFileSync(path.join(CONFIG_DIR, 'billing-swagger.yaml'), 'utf8'));
        const transformConfig = yaml.load(fs.readFileSync(path.join(CONFIG_DIR, 'billing-transform.yaml'), 'utf8'));
        const baseUrl = `http://127.0.0.1:${apiPort}/billing/v1`;
        const services = {
            // Basic configured in the service
            billing:  { name: 'billing',  baseUrl, swagger, transformConfig, auth: { type: 'basic', username: 'billing-svc', password: 'svc-pw' } },
            // bearer service: the caller's token is propagated
            billingb: { name: 'billingb', baseUrl, swagger, transformConfig, auth: { type: 'bearer' } }
        };
        const mcpRestServer = new McpRestServer({
            authResolver: new AuthResolver(),
            helpers: { resolveEnvDeep: o => o },
            authenticationService: { authenticate: async h => (h.authorization === `Bearer ${GATEWAY_SVC_TOKEN}`
                ? { valid: true, principal: { preferred_username: 'ai-gateway' } } : { valid: false, reason: 'Unauthorized' }) },
            trustedCallerUsernames: ['ai-gateway']
        });
        mcpRestServer.getService = async (name) => services[name] ?? null;
        mcpAdapter = new McpServerWebSocketAdapter({ mcpServer: mcpRestServer, port: 0, host: '127.0.0.1', asyncapiEnabled: false });
        await mcpAdapter.start();
        const mcpPort = mcpAdapter._httpServer.address().port;

        mcpClient = new McpWebSocketClient({ url: `ws://127.0.0.1:${mcpPort}`, headers: { Authorization: `Bearer ${GATEWAY_SVC_TOKEN}` }, timeout: 5000 });
        await mcpClient.connect();
        const connection = { name: 'demo', transport: 'websocket', propagateAuth: true };
        const mcpGateway = new McpGateway(
            { getConnection: async () => connection, getClient: async () => mcpClient },
            { getTool: async (name) => ({ name, annotations: { connection: 'demo' }, inputSchema: {} }) },
            {}
        );
        mcpGateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
        gatewayAdapter = new AiGatewayHttpAdapter({
            aiGateway: { mcpCallTool: (name, args, metadata) => mcpGateway.callTool(name, args, metadata) },
            port: 0, host: '127.0.0.1', swaggerEnabled: false,
            authenticationService: { authenticate: async h => h.authorization?.startsWith('Bearer ')
                ? { valid: true, principal: { preferred_username: 'agent', roles: [] } }
                : { valid: false, reason: 'Unauthorized' } }
        });
        await gatewayAdapter.start();
        gatewayUrl = `http://127.0.0.1:${gatewayAdapter._server.info.port}`;
    });

    afterAll(async () => {
        await gatewayAdapter?.stop();
        await mcpClient?.close();
        await mcpAdapter?.stop();
        api.closeAllConnections?.();
        await new Promise(r => api.close(r));
        spies.forEach(s => s.mockRestore());
    });

    beforeEach(() => { apiCalls.length = 0; });

    const callTool = (tool, args, token = USER_TOKEN) => fetch(`${gatewayUrl}/mcp/tools/${tool}/call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ arguments: args })
    });

    test('basic service, no caller credential → the service Basic is used → 200', async () => {
        const res = await callTool('billing__get_invoices', { customerId: '1001' });
        expect(res.status).toBe(200);
        expect(apiCalls[0].authorization).toBe(SVC_BASIC);
    });

    test('basic service, wrong __auth_* Basic → consumer gets 401 + WWW-Authenticate from the API', async () => {
        const res = await callTool('billing__get_invoices', { customerId: '1001', __auth_username: 'other', __auth_password: 'bad' });
        expect(apiCalls[0].authorization).toBe(basic('other', 'bad'));
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Basic realm="api"');
        expect(await res.json()).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', upstream: { status: 401, source: 'backend', tool: 'billing__get_invoices' } });
    });

    test('bearer service, expired propagated token → consumer gets 401 + WWW-Authenticate', async () => {
        const res = await callTool('billingb__get_invoices', { customerId: '1001' }, 'expired');
        expect(apiCalls[0].authorization).toBe('Bearer expired');
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expect(await res.json()).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', upstream: { status: 401, source: 'backend' } });
    });

    test('bearer service, valid propagated token → 200', async () => {
        const res = await callTool('billingb__get_invoices', { customerId: '1001' });
        expect(res.status).toBe(200);
        expect(apiCalls[0].authorization).toBe(`Bearer ${USER_TOKEN}`);
    });
});
