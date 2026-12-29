// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Lifecycle of an MCP connection over the network, as the console drives it: the real builder
 * (in-memory persistence), the real HTTP adapter and a real MCP server behind an API key — the
 * one generated apps embed — over `http` and `httpsse`.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const AiGatewayBuilder = require('../../infraestructure/build/AiGatewayBuilder.js');
const GatewayFactory = require('../../infraestructure/build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../infraestructure/build/McpConnectionsConfigParser.js');
const AuthorizationRepository = require('../../infraestructure/output/repository/authorization/AuthorizationRepository.js');
const AiGatewayHttpAdapter = require('../../infraestructure/input/aiGateway/AiGatewayHttpAdapter.js');
const { startEmbeddedMcpServer } = require('../../../blz-mcp-embedded/index.js');
const { loadEmbeddedMcpConfig } = require('../../../blz-mcp-embedded/EmbeddedMcpConfig.js');
const Helpers = require('@beesionllc/commons').Helpers;

const KEY = 'inbound-key';
const operation = (operationId) => ({ get: { operationId, summary: operationId, responses: { 200: { description: 'ok' } } } });
const SWAGGER = { openapi: '3.0.0', info: { title: 'Orders', version: '1.0.0' }, paths: { '/orders': operation('listOrders'), '/customers': operation('listCustomers') } };

const freePort = () => new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

describe('MCP connections — add, update, refresh and remove over HTTP', () => {
    let rest, mcp, ports, gateway, adapter, base, spies, folder;

    beforeAll(async () => {
        spies = ['log', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        rest = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ path: req.url })); });
        await new Promise(r => rest.listen(0, '127.0.0.1', r));
        ports = { http: await freePort(), httpsse: await freePort() };
        const config = loadEmbeddedMcpConfig({
            name: 'MsOrders', enableMcpServer: true,
            mcpTransports: [{ protocol: 'Http', port: ports.http }, { protocol: 'Http SSE', port: ports.httpsse }],
            mcpAuthentication: { adapter: 'local', type: 'apikey', header: 'X-Api-Key', value: KEY },
        }, { env: {}, restPort: rest.address().port });
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-folders-'));
        fs.mkdirSync(path.join(folder, 'resources', 'Guides'), { recursive: true });
        fs.mkdirSync(path.join(folder, 'prompts'));
        fs.writeFileSync(path.join(folder, 'resources', 'Guides', 'Orders.md'), '# How orders work');
        fs.writeFileSync(path.join(folder, 'prompts', 'CheckOrder.md'), '---\narguments:\n  - name: id\n    required: true\n---\nCheck order {{id}}.');
        mcp = await startEmbeddedMcpServer({
            systemName: 'MsOrders', swagger: SWAGGER, baseUrl: `http://127.0.0.1:${rest.address().port}`, config,
            resourcesPath: path.join(folder, 'resources'), promptsPath: path.join(folder, 'prompts'),
        });
    });

    afterAll(async () => {
        await Promise.allSettled(mcp.servers.map(s => s.adapter.stop()));
        fs.rmSync(folder, { recursive: true, force: true });
        rest.closeAllConnections?.();
        await new Promise(r => rest.close(r));
        spies.forEach(s => s.mockRestore());
    });

    beforeEach(async () => {
        const memory = { adapter: 'memory', prefix: 'test:' };
        const gf = new GatewayFactory({
            config: {
                security: { apiKeyEncryptionSecret: 'integration-secret' },
                persistence: { usecases: Object.fromEntries(['document', 'mcp', 'trace', 'approval', 'conversation', 'exchange', 'exchangeTrace', 'tenant', 'account', 'audit'].map(k => [k, memory])) },
            },
            helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser(),
        });
        gf.buildAuthorizationRepository = () => new AuthorizationRepository({ prefix: 'Test', adapter: 'memory' });
        gateway = await new AiGatewayBuilder().build({ factory: gf });
        // A deployed gateway holds database clients and timers, which are circular: answering with
        // the gateway object itself was a 500 there and passed unnoticed with in-memory stores.
        gateway._mcpGateway._circular = gateway._mcpGateway;
        gateway._agentGateway._circular = gateway._agentGateway;
        adapter = new AiGatewayHttpAdapter({
            aiGateway: gateway, port: 0, host: '127.0.0.1', swaggerEnabled: false,
            authenticationService: { authenticate: async () => ({ valid: true, principal: { preferred_username: 'admin', roles: ['admin'] } }) },
        });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });

    afterEach(async () => {
        gateway._mcpGateway._connectionService._dropClients('orders');
        await adapter.stop();
    });

    const call = async (method, path, body) => {
        const res = await fetch(`${base}${path}`, {
            method, headers: { Authorization: 'Bearer x', Connection: 'close', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json() };
    };
    const stored = async () => (await gateway._mcpGateway._mcpRepository.listToolsByConnection('orders'));
    const active = async () => (await stored()).filter(t => !t.annotations.deleted).map(t => t.name).sort();
    const orders = (transport, extra = {}) => ({
        name: 'orders', transport, url: `http://127.0.0.1:${ports[transport]}`, headers: { 'X-Api-Key': KEY },
        implements: ['tools', 'resources', 'prompts'], ...extra,
    });

    describe.each(['http', 'httpsse'])('%s', (transport) => {
        test('add → update the prefix → refresh → remove, each one answering 2xx', async () => {
            const added = await call('POST', '/mcp/connections', orders(transport));
            expect(added).toMatchObject({ status: 201, body: { connection: 'orders', registered: { tools: 2 }, failed: [] } });
            expect(await active()).toEqual(['listCustomers', 'listOrders']);

            const updated = await call('PUT', '/mcp/connections/orders', orders(transport, { prefix: 'orders_' }));
            expect(updated).toMatchObject({ status: 200, body: { registered: { tools: 2 }, failed: [] } });
            expect(await active()).toEqual(['orders_listCustomers', 'orders_listOrders']);

            const refreshed = await call('POST', '/mcp/connections/orders/refresh');
            expect(refreshed).toMatchObject({ status: 200, body: { connection: 'orders', registered: { tools: 2 }, failed: [] } });

            const removed = await call('DELETE', '/mcp/connections/orders');
            expect(removed).toEqual({ status: 200, body: { connection: 'orders', permissions: [] } });
            expect(await stored()).toEqual([]);
            expect(await gateway.mcpListConnectionNames()).toEqual([]);
        });

        test.each([['without prefix', ''], ['with prefix', 'orders_']])('reads a resource and gets a prompt %s', async (_, prefix) => {
            const added = await call('POST', '/mcp/connections', orders(transport, prefix ? { prefix } : {}));
            expect(added.body).toMatchObject({ registered: { resources: 1, prompts: 1 }, failed: [] });

            const read = await call('POST', '/mcp/resources/read', { uri: 'resource://Guides/Orders.md' });
            expect(read).toMatchObject({ status: 200, body: { contents: [{ uri: 'resource://Guides/Orders.md', text: '# How orders work' }] } });
            expect((await call('POST', '/mcp/resources/read', { uri: 'resource://Nope.md' })).status).toBe(404);

            const prompt = await call('POST', `/mcp/prompts/${prefix}CheckOrder/get`, { arguments: { id: '7' } });
            expect(prompt).toMatchObject({ status: 200, body: { messages: [{ role: 'user', content: { type: 'text', text: 'Check order 7.' } }] } });

            const missing = await call('POST', `/mcp/prompts/${prefix}CheckOrder/get`, { arguments: {} });
            expect(missing.status).toBe(400);
            expect(JSON.stringify(missing.body)).toContain('missing required argument(s): id');
        });

        test('the published endpoint (…/mcp) works as url too', async () => {
            const res = await call('POST', '/mcp/connections', orders(transport, { url: `http://127.0.0.1:${ports[transport]}/mcp` }));
            expect(res.body).toMatchObject({ registered: { tools: 2 }, failed: [] });
        });

        test('a wrong key is saved and reported, never with the key; fixing it brings the tools', async () => {
            const wrong = await call('POST', '/mcp/connections', orders(transport, { headers: { 'X-Api-Key': 'wrong-secret' } }));
            expect(wrong.status).toBe(201);
            expect(wrong.body.registered).toEqual({});
            expect(wrong.body.failed).toEqual([{ capability: 'connect', message: expect.stringContaining('401') }]);
            expect(JSON.stringify(wrong.body)).not.toContain('wrong-secret');

            const fixed = await call('PUT', '/mcp/connections/orders', orders(transport));
            expect(fixed.body).toMatchObject({ registered: { tools: 2 }, failed: [] });
        });

        test('a client opened by a caller session does not outlive a key change', async () => {
            await call('POST', '/mcp/connections', orders(transport));
            const service = gateway._mcpGateway._connectionService;
            const session = { origin: { sessionId: 's1' } };
            await service.getClient('orders', session);

            await call('PUT', '/mcp/connections/orders', orders(transport, { headers: { 'X-Api-Key': 'rotated' } }));
            await expect(service.getClient('orders', session)).rejects.toThrow(/401/);
        });
    });

    test('an unreachable server says why', async () => {
        const res = await call('POST', '/mcp/connections', { ...orders('http'), url: `http://127.0.0.1:${await freePort()}` });
        expect(res.status).toBe(201);
        expect(res.body.failed).toEqual([{ capability: 'connect', message: expect.stringContaining('ECONNREFUSED') }]);
    });

    test('refreshing an unknown connection is a 404', async () => {
        expect(await call('POST', '/mcp/connections/nope/refresh')).toMatchObject({ status: 404, body: { code: 'MCP_CONNECTION_NOT_FOUND' } });
    });

    test('removing a connection takes its tools out of the permissions — wildcards and other tools stay', async () => {
        await call('POST', '/mcp/connections', orders('http'));
        await call('POST', '/a2a/authorization/permissions', { name: 'sales', tools: ['listOrders', 'crm_search', 'list*'], skills: ['quote'] });
        await call('POST', '/a2a/authorization/permissions', { name: 'support', tools: ['crm_search'] });
        // Granted under its first name, then the connection got a prefix: that name goes too.
        await call('PUT', '/mcp/connections/orders', orders('http', { prefix: 'orders_' }));
        await call('POST', '/a2a/authorization/permissions', { name: 'ops', tools: ['orders_listCustomers'] });

        const removed = await call('DELETE', '/mcp/connections/orders');

        expect(removed.body.permissions).toEqual(expect.arrayContaining([{ permission: 'sales', tools: ['listOrders'] }, { permission: 'ops', tools: ['orders_listCustomers'] }]));
        expect(removed.body.permissions).toHaveLength(2);
        expect(await gateway.a2aGetPermission('sales')).toMatchObject({ tools: ['crm_search', 'list*'], skills: ['quote'] });
        expect((await gateway.a2aGetPermission('ops')).tools).toEqual([]);
        expect((await gateway.a2aGetPermission('support')).tools).toEqual(['crm_search']);
    });

    test('A2A connections answer the same way', async () => {
        const srv = { name: 'agents', transport: 'http', url: 'http://127.0.0.1:1' };
        expect(await call('POST', '/a2a/connections', srv)).toEqual({ status: 201, body: { connection: 'agents' } });
        expect(await call('PUT', '/a2a/connections/agents', srv)).toEqual({ status: 200, body: { connection: 'agents' } });
        expect(await call('DELETE', '/a2a/connections/agents')).toEqual({ status: 200, body: { connection: 'agents' } });
    });
});
