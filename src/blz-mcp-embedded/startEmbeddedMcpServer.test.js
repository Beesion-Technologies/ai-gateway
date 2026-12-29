// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// End-to-end over real sockets: a fake system REST API on loopback, the
// embedded MCP server in front of it, and MCP JSON-RPC calls over `http`.
const http = require('http');
const net  = require('net');
const { startEmbeddedMcpServer, loadEmbeddedMcpConfig } = require('./index');

const SWAGGER = {
    paths: {
        '/orders/{id}': {
            get: { operationId: 'getOrder', summary: 'Get an order', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] },
        },
    },
};

/** Free port from the OS (closed right away, so the adapter can bind it). */
const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
    });
});

let rest, restUrl, restRequests;
let started = [];

beforeAll(async () => {
    restRequests = [];
    rest = http.createServer((req, res) => {
        restRequests.push({ url: req.url, headers: req.headers });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: req.url.split('/').pop(), status: 'open' }));
    });
    await new Promise(resolve => rest.listen(0, '127.0.0.1', resolve));
    restUrl = `http://127.0.0.1:${rest.address().port}`;
});

afterAll(() => new Promise(resolve => rest.close(resolve)));

beforeEach(() => {
    restRequests.length = 0;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    await Promise.allSettled(started.flatMap(r => r.servers.map(s => s.adapter.stop())));
    started = [];
    jest.restoreAllMocks();
});

const start = async (opts) => {
    const result = await startEmbeddedMcpServer({ systemName: 'MsOrders', swagger: SWAGGER, baseUrl: restUrl, ...opts });
    started.push(result);
    return result;
};

const rpc = (port, method, params, headers = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).then(async r => ({ status: r.status, body: await r.json() }));

describe('canonical config', () => {
    test('three transports, Auth A on all of them, Auth B on the loopback call', async () => {
        const [httpPort, ssePort, wsPort] = [await freePort(), await freePort(), await freePort()];
        const config = loadEmbeddedMcpConfig({
            name: 'MsOrders',
            enableMcpServer: true,
            mcpTransports: [{ protocol: 'Http', port: httpPort }, { protocol: 'Http SSE', port: ssePort }, { protocol: 'WS', port: wsPort }],
            mcpAuthentication: { adapter: 'local', type: 'apikey', header: 'X-Mcp-Api-Key', value: 'inbound-key' },
            mcpAuth: { type: 'bearer', value: 'loopback-token' },
            mcpGatewayPrefix: 'orders',
        }, { env: {}, restPort: rest.address().port });

        const { mcpRestServer, servers } = await start({ config });

        expect(mcpRestServer).not.toBeNull();
        expect(servers.map(s => [s.transport, s.port])).toEqual([['http', httpPort], ['httpSse', ssePort], ['webSocket', wsPort]]);
        expect(servers.map(s => s.docsUrl)).toEqual([
            `http://localhost:${httpPort}/swagger`, `http://localhost:${ssePort}/swagger`, `http://localhost:${wsPort}/asyncapi`,
        ]);

        // Auth A
        expect((await rpc(httpPort, 'tools/list', {})).status).toBe(401);
        const list = await rpc(httpPort, 'tools/list', {}, { 'X-Mcp-Api-Key': 'inbound-key' });
        expect(list.status).toBe(200);
        expect(list.body.result.tools.map(t => t.name)).toEqual(['getOrder']);

        // Tool call → loopback REST with Auth B; the inbound key never reaches the backend.
        const call = await rpc(httpPort, 'tools/call', { name: 'getOrder', arguments: { id: '42' } }, { 'X-Mcp-Api-Key': 'inbound-key' });
        expect(call.status).toBe(200);
        expect(call.body.result.isError).toBeFalsy();
        expect(JSON.stringify(call.body.result.content)).toContain('42');
        expect(restRequests).toHaveLength(1);
        expect(restRequests[0].url).toBe('/orders/42');
        expect(restRequests[0].headers.authorization).toBe('Bearer loopback-token');
        expect(restRequests[0].headers['x-mcp-api-key']).toBeUndefined();

        // Other transports are up behind the same auth.
        expect((await fetch(`http://127.0.0.1:${ssePort}/status`)).status).toBe(200);
        expect((await fetch(`http://127.0.0.1:${wsPort}/status`)).status).toBe(200);

        // Descriptor uses AiGateway's transport names and the configured prefix.
        const logged = console.log.mock.calls.map(c => c[0]).join('\n');
        expect(logged).toContain(`{"name":"MsOrders","transport":"http","url":"http://localhost:${httpPort}/mcp","prefix":"orders"}`);
        expect(logged).toContain('"transport":"httpsse"');
        expect(logged).toContain(`"transport":"websocket","url":"ws://localhost:${wsPort}/mcp"`);

        // Protected → no "open" warning.
        expect(console.warn).not.toHaveBeenCalled();
    });

    test('no authentication on a non-loopback host → warning; loopback-only → none', async () => {
        const [p1, p2] = [await freePort(), await freePort()];
        await start({ config: loadEmbeddedMcpConfig({ name: 'MsOrders', enableMcpServer: true,
            mcpTransports: [{ protocol: 'Http', port: p1 }] }, { env: {}, restPort: 1 }) });
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`http (0.0.0.0:${p1}) accept connections without authentication`));

        console.warn.mockClear();
        await start({ config: loadEmbeddedMcpConfig({ name: 'MsOrders', enableMcpServer: true,
            mcpTransports: [{ protocol: 'WS', port: p2, host: '127.0.0.1' }] }, { env: {}, restPort: 1 }) });
        expect(console.warn).not.toHaveBeenCalled();
    });

    test('swagger disabled → no docsUrl', async () => {
        const p = await freePort();
        const { servers } = await start({ config: loadEmbeddedMcpConfig({ name: 'MsOrders' }, {
            env: { BLZ_MCP_CONFIG: `enabled: true\ntransports: { http: { port: ${p}, host: 127.0.0.1, swagger: { enabled: false } } }` }, restPort: 1,
        }) });
        expect(servers[0].docsUrl).toBeNull();
    });

    test('enabled: false → nothing started', async () => {
        const result = await start({ config: { enabled: false } });
        expect(result).toEqual({ mcpRestServer: null, servers: [] });
    });

    test('a port in use → rejects, and the transports already started are closed', async () => {
        const [p1, busy] = [await freePort(), await freePort()];
        const blocker = net.createServer();
        await new Promise(resolve => blocker.listen(busy, '0.0.0.0', resolve));
        try {
            await expect(start({ config: loadEmbeddedMcpConfig({ name: 'MsOrders', enableMcpServer: true,
                mcpTransports: [{ protocol: 'Http', port: p1 }, { protocol: 'WS', port: busy }] }, { env: {}, restPort: 1 }) }))
                .rejects.toThrow(/transports\.webSocket \(port \d+\) failed to start/);
            // p1 is free again
            await new Promise((resolve, reject) => { const s = net.createServer().once('error', reject).listen(p1, '0.0.0.0', () => s.close(resolve)); });
        } finally {
            await new Promise(resolve => blocker.close(resolve));
        }
    });
});

describe('legacy call shape (startups generated before the canonical config)', () => {
    afterEach(() => { delete process.env.BLZ_MCP_CONFIG; });

    test('port + ["sse","websocket"] → same ports as before (base, base + 1)', async () => {
        const base = await freePort();
        const { servers } = await start({ port: base, transports: ['websocket', 'sse'], auth: '{"type":"apiKey","value":"k"}' });
        expect(servers.map(s => [s.transport, s.port])).toEqual([['httpSse', base], ['webSocket', base + 1]]);
    });

    test('env overrides apply to legacy callers too (BLZ_MCP_CONFIG enabled: false)', async () => {
        process.env.BLZ_MCP_CONFIG = 'enabled: false';
        const result = await start({ port: await freePort(), transports: ['sse'] });
        expect(result).toEqual({ mcpRestServer: null, servers: [] });
    });
});

describe('resources and prompts', () => {
    test('McpResources / McpPrompts folders are published next to the tools', async () => {
        const Fs = require('fs'), Os = require('os'), Path = require('path');
        const base = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'mcp-embedded-'));
        const resourcesPath = Path.join(base, 'McpResources'), promptsPath = Path.join(base, 'McpPrompts');
        Fs.mkdirSync(Path.join(resourcesPath, 'Policies'), { recursive: true });
        Fs.mkdirSync(promptsPath);
        Fs.writeFileSync(Path.join(resourcesPath, 'Policies', 'Returns.md'), '# Returns\n30 days.');
        Fs.writeFileSync(Path.join(resourcesPath, 'index.yaml'), 'Policies/Returns.md:\n  description: Return policy\n');
        Fs.writeFileSync(Path.join(promptsPath, 'CheckOrder.md'), '---\ndescription: Checks an order\narguments:\n  - name: id\n    required: true\n---\nCheck order {{id}} with getOrder.');
        const httpPort = await freePort();
        const config = loadEmbeddedMcpConfig({ name: 'MsOrders', enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: httpPort }] },
            { env: {}, restPort: rest.address().port });

        await start({ config, resourcesPath, promptsPath });

        const resources = await rpc(httpPort, 'resources/list', {});
        expect(resources.body.result.resources).toEqual([
            { uri: 'resource://Policies/Returns.md', name: 'Policies/Returns', title: 'Returns.md', description: 'Return policy', mimeType: 'text/markdown' },
        ]);
        const read = await rpc(httpPort, 'resources/read', { uri: 'resource://Policies/Returns.md' });
        expect(read.body.result.contents).toEqual([{ uri: 'resource://Policies/Returns.md', mimeType: 'text/markdown', text: '# Returns\n30 days.' }]);

        const prompts = await rpc(httpPort, 'prompts/list', {});
        expect(prompts.body.result.prompts).toEqual([
            { name: 'CheckOrder', description: 'Checks an order', arguments: [{ name: 'id', required: true }] },
        ]);
        const prompt = await rpc(httpPort, 'prompts/get', { name: 'CheckOrder', arguments: { id: '42' } });
        expect(prompt.body.result.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Check order 42 with getOrder.' } }]);
        const missing = await rpc(httpPort, 'prompts/get', { name: 'CheckOrder', arguments: {} });
        expect(missing.body.error.code).toBe(-32602);

        expect((await rpc(httpPort, 'tools/list', {})).body.result.tools.map(t => t.name)).toEqual(['getOrder']);
    });
});

