// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// End to end with a synthetic `billing` API (testSupport/billing-swagger.yaml and its transform):
//   consumer ──HTTP (Bearer)──▶ AiGatewayHttpAdapter ──▶ McpGateway ──HTTP+SSE──▶
//   McpServerHttpSseAdapter ──▶ McpRestServer ──HTTP (same Bearer)──▶ fake billing API
// Each Postman request must reach the API exactly as Postman sends it (method,
// path, X-QueryString / query / body) with the consumer's token as the only
// Authorization, and a 401 from the API must come back to the consumer as 401.
const fs   = require('fs');
const path = require('path');
const http = require('http');
const yaml = require('js-yaml');

const AiGatewayHttpAdapter    = require('./AiGatewayHttpAdapter');
const McpServerHttpSseAdapter = require('../mcpServer/McpServerHttpSseAdapter');
const McpHttpSseClient        = require('../../output/mcpClient/McpHttpSseClient');
const McpGateway              = require('../../../application/core/McpGateway');
const McpRestServer           = require('../../../../blz-mcp-restserver/application/McpRestServer');
const AuthResolver            = require('../../../../blz-mcp-restserver/application/helper/AuthResolver');

const CONFIG_DIR        = path.join(__dirname, 'testSupport');
const GATEWAY_SVC_TOKEN = 'gateway-svc';       // gateway's own credential for the MCP REST Server
const USER_TOKEN        = 'user-oauth-token';  // what the consumer got from /oauth2/v1/token

const CASES = [
    {
        operation: 'customer search: arguments joined in the X-QueryString header',
        tool: 'get_customer',
        args: { documentType: 'PASSPORT', documentId: 'X0000001' },
        expect: { method: 'GET', url: '/billing/v1/customers', xQueryString: 'documentType=PASSPORT&documentId=X0000001' }
    },
    {
        operation: 'invoices: optional argument left out of the header',
        tool: 'get_invoices',
        args: { customerId: '1001' },
        expect: { method: 'GET', url: '/billing/v1/invoices', xQueryString: 'customerId=1001' }
    },
    {
        operation: 'invoices: optional argument included',
        tool: 'get_invoices',
        args: { customerId: '1001', accountId: 'A-1' },
        expect: { method: 'GET', url: '/billing/v1/invoices', xQueryString: 'customerId=1001&accountId=A-1' }
    },
    {
        operation: 'payment plan (POST): body as is, header taken from the body',
        tool: 'create_payment_plan',
        args: { data: { accountId: 'A-1', optionId: '7-100', firstDueDate: '2026-04-01' } },
        expect: {
            method: 'POST', url: '/billing/v1/payment-plans', xQueryString: 'accountId=A-1',
            body: { data: { accountId: 'A-1', optionId: '7-100', firstDueDate: '2026-04-01' } }
        }
    },
    {
        operation: 'payment slip: plain query parameters',
        tool: 'get_payment_slip',
        args: { planId: '5001', installmentNumber: 2 },
        expect: { method: 'GET', url: '/billing/v1/payment-plans/slips?planId=5001&installmentNumber=2' }
    }
];

describe('E2E billing API: bearer propagated, errors back', () => {
    let api, apiCalls, mcpAdapter, mcpClient, gatewayAdapter, gatewayUrl, spies;

    const listen = (server) => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

    beforeAll(async () => {
        spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));

        // ── fake billing API ────────────────────────────────────────────
        apiCalls = [];
        api = http.createServer((req, res) => {
            let raw = '';
            req.on('data', c => { raw += c; });
            req.on('end', () => {
                apiCalls.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
                if (req.headers.authorization !== `Bearer ${USER_TOKEN}`) {
                    res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' });
                    res.end('{"error":"invalid_token"}');
                    return;
                }
                res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
                res.end('{"apiVersion":"1","transactionId":"t","data":{}}');
            });
        });
        const apiPort = await listen(api);

        // ── MCP REST Server with the swagger + transform ────────────────
        const service = {
            name: 'billing',
            baseUrl: `http://127.0.0.1:${apiPort}/billing/v1`,
            swagger: yaml.load(fs.readFileSync(path.join(CONFIG_DIR, 'billing-swagger.yaml'), 'utf8')),
            transformConfig: yaml.load(fs.readFileSync(path.join(CONFIG_DIR, 'billing-transform.yaml'), 'utf8')),
            auth: { type: 'bearer' }
        };
        const mcpRestServer = new McpRestServer({
            authResolver: new AuthResolver(),
            helpers: { resolveEnvDeep: o => o },
            authenticationService: { authenticate: async h => (h.authorization === `Bearer ${GATEWAY_SVC_TOKEN}`
                ? { valid: true, principal: { preferred_username: 'ai-gateway' } } : { valid: false, reason: 'Unauthorized' }) },
            trustedCallerUsernames: ['ai-gateway']   // only the gateway may forward the user's token
        });
        mcpRestServer.getService = async (name) => (name === 'billing' ? service : null);
        mcpAdapter = new McpServerHttpSseAdapter({ mcpServer: mcpRestServer, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await mcpAdapter.start();
        const mcpPort = mcpAdapter._httpServer.address().port;

        // ── AI Gateway side ──────────────────────────────────────────────────
        mcpClient = new McpHttpSseClient({ url: `http://127.0.0.1:${mcpPort}`, headers: { Authorization: `Bearer ${GATEWAY_SVC_TOKEN}` }, timeout: 5000 });
        await mcpClient.connect();
        // MCP REST Server tools are already named '<service>__<tool>' — no extra gateway prefix.
        const connection = { name: 'demo', transport: 'httpsse', propagateAuth: true };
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
        mcpAdapter?._httpServer?.closeAllConnections?.();
        await mcpAdapter?.stop();
        api.closeAllConnections?.();
        await new Promise(r => api.close(r));
        spies.forEach(s => s.mockRestore());
    });

    beforeEach(() => { apiCalls.length = 0; });

    const callTool = (tool, args, token) => fetch(`${gatewayUrl}/mcp/tools/billing__${tool}/call`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ arguments: args })
    });

    test.each(CASES)('$operation → $tool reaches the API with the consumer token', async ({ tool, args, expect: exp }) => {
        const res = await callTool(tool, args, USER_TOKEN);

        expect(res.status).toBe(200);
        expect(apiCalls).toHaveLength(1);
        const call = apiCalls[0];
        expect(call.method).toBe(exp.method);
        expect(call.url).toBe(exp.url);
        expect(call.headers.authorization).toBe(`Bearer ${USER_TOKEN}`);   // never the gateway's own credential
        if (exp.xQueryString) expect(call.headers['x-querystring']).toBe(exp.xQueryString);
        else expect(call.headers['x-querystring']).toBeUndefined();
        if (exp.body) expect(call.body).toEqual(exp.body);
    });

    test.each(CASES)('$operation → expired token: consumer gets 401 + WWW-Authenticate', async ({ tool, args }) => {
        const res = await callTool(tool, args, 'expired');

        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expect(await res.json()).toMatchObject({
            code: 'UPSTREAM_UNAUTHORIZED', isError: true,
            upstream: { status: 401, source: 'backend', tool: `billing__${tool}` }
        });
        expect(apiCalls[0].headers.authorization).toBe('Bearer expired');
    });
});
