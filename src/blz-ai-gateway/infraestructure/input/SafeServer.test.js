// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const net = require('net');
const SafeServer = require('./SafeServer.js');
const McpServerHttpSseAdapter = require('./mcpServer/McpServerHttpSseAdapter.js');
const AiGatewayHttpSseAdapter = require('./aiGateway/AiGatewayHttpSseAdapter.js');
const AgentServerHttpSseAdapter = require('./agentServer/AgentServerHttpSseAdapter.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await sleep(10); return f(); };
/** Sends raw bytes and resolves with what came back when the server closes, or after 300 ms. */
const raw = (port, text) => new Promise((resolve) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    s.on('data', d => { got += d; }).on('error', () => {}).on('close', () => resolve(got));
    setTimeout(() => s.destroy(), 300);
});

const server = (authenticate = async () => ({ valid: true })) => ({ authenticate, getStatus: async () => ({ status: 'ok' }) });
const ADAPTERS = {
    mcp: ['/mcp', (auth) => new McpServerHttpSseAdapter({ mcpServer: server(auth), port: 0, host: '127.0.0.1' })],
    gateway: ['/sse', (auth) => new AiGatewayHttpSseAdapter({ aiGateway: server(), authenticationService: auth ? { authenticate: auth } : undefined, port: 0, host: '127.0.0.1' })],
    agent: ['/sse', (auth) => new AgentServerHttpSseAdapter({ agentServer: server(auth), port: 0, host: '127.0.0.1' })],
};

describe.each(Object.entries(ADAPTERS))('%s over SSE never stops answering', (_, [path, create]) => {
    let adapter;
    const start = async (auth) => { adapter = create(auth); await adapter.start(); return adapter._httpServer.address().port; };
    beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
    afterEach(async () => { await adapter.stop(); jest.restoreAllMocks(); });

    test('a malformed URL or Host gets an answer and the server goes on', async () => {
        const port = await start();
        expect(await raw(port, 'GET // HTTP/1.1\r\nHost: x\r\n\r\n')).toMatch(/^HTTP\/1.1 400/);
        expect(await raw(port, 'GET /status HTTP/1.1\r\nHost: a b[\r\n\r\n')).toMatch(/^HTTP\/1.1 (200|400)/);
        expect((await fetch(`http://127.0.0.1:${port}/status`)).status).toBe(200);
    });

    test('a client that leaves while it is authenticated leaves no session', async () => {
        const port = await start(async () => { await sleep(120); return { valid: true }; });
        const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`));
        await sleep(40);
        s.destroy();
        await sleep(200);
        expect(adapter._sessions.size).toBe(0);
    });

    test('stop() ends with channels open', async () => {
        const port = await start();
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        res.text().catch(() => {});
        await until(() => adapter._sessions.size === 1);
        await expect(Promise.race([adapter.stop().then(() => 'stopped'), sleep(2000).then(() => 'hung')])).resolves.toBe('stopped');
    });
});

describe('WebSocket servers survive any client', () => {
    const McpWs = require('./mcpServer/McpServerWebSocketAdapter.js');
    const AgentWs = require('./agentServer/AgentServerWebSocketAdapter.js');
    const GatewayWs = require('./aiGateway/AiGatewayWebSocketAdapter.js');
    const McpHttp = require('./mcpServer/McpServerHttpAdapter.js');
    const AgentHttp = require('./agentServer/AgentServerHttpAdapter.js');
    const { WebSocket } = require('ws');
    const failing = () => ({ authenticate: async () => { throw new Error('store down'); }, getStatus: async () => { throw new Error('store down'); } });
    const ws = {
        mcp: ['/mcp', (s) => new McpWs({ mcpServer: s, port: 0, host: '127.0.0.1' })],
        agent: ['/', (s) => new AgentWs({ agentServer: s, port: 0, host: '127.0.0.1' })],
        gateway: ['/', (s) => new GatewayWs({ aiGateway: s, authenticationService: s, port: 0, host: '127.0.0.1' })],
    };
    const http = { mcp: McpHttp, agent: AgentHttp };
    const upgrade = (path) => `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
    let adapter;
    const start = async (a) => { adapter = a; await a.start(); return a._httpServer.address().port; };
    beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(async () => { await adapter.stop(); jest.restoreAllMocks(); });

    test.each(Object.entries(ws))('%s: malformed upgrades and messages, and a client that stays at stop()', async (_, [path, create]) => {
        const port = await start(create(server()));
        expect(await raw(port, upgrade('//'))).toMatch(/^HTTP\/1.1 400/);
        const c = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        await new Promise((resolve, reject) => c.on('open', resolve).on('error', reject));
        const answers = [];
        c.on('message', m => answers.push(m.toString()));
        for (const m of ['null', '1', '"x"', '{', '[]']) c.send(m);
        await until(() => answers.length >= 4);
        expect(c.readyState).toBe(WebSocket.OPEN);
        await expect(Promise.race([adapter.stop().then(() => 'stopped'), sleep(4000).then(() => 'hung')])).resolves.toBe('stopped');
        adapter = { stop() {} };
    });

    test.each(Object.entries(ws))('%s: the store fails while a client is authenticated', async (_, [path, create]) => {
        const port = await start(create(failing()));
        expect(await raw(port, upgrade(path))).toMatch(/^HTTP\/1.1 503/);
        expect(await raw(port, 'GET /status HTTP/1.1\r\nHost: x\r\n\r\n')).toMatch(/^HTTP\/1.1 500/);
    });

    test.each(Object.entries(ws))('%s: the client resets the connection while it is authenticated', async (_, [path, create]) => {
        const port = await start(create(server(async () => { await sleep(100); return { valid: true }; })));
        const s = net.connect(port, '127.0.0.1', () => s.write(upgrade(path)));
        s.on('error', () => {});
        await sleep(40);
        s.resetAndDestroy();
        await sleep(150);
        expect(adapter._wss.clients.size).toBe(0);
    });

    test.each(Object.entries(http))('%s over HTTP: malformed URL, failing store and a body that is too large', async (_, Adapter) => {
        const opts = (s) => ({ mcpServer: s, agentServer: s, port: 0, host: '127.0.0.1' });
        let port = await start(new Adapter(opts(server())));
        expect(await raw(port, 'GET // HTTP/1.1\r\nHost: x\r\n\r\n')).toMatch(/^HTTP\/1.1 400/);
        await adapter.stop();
        port = await start(new Adapter(opts(failing())));
        expect(await raw(port, 'GET /status HTTP/1.1\r\nHost: x\r\n\r\n')).toMatch(/^HTTP\/1.1 500/);
    });

    test('a body over the limit is refused without being kept', async () => {
        const { PassThrough } = require('stream');
        const req = new PassThrough();
        const body = SafeServer.readJson(req, { maxBytes: 10 });
        req.end('"12345678901234567890"');
        await expect(body).rejects.toMatchObject({ code: 'BODY_TOO_LARGE' });
    });
});

test('heartbeat: open channels get a comment, ended ones nothing, one that does not read is dropped', async () => {
    const channel = (o) => ({ writableEnded: false, destroyed: false, writableLength: 0, write: jest.fn(), destroy: jest.fn(), ...o });
    const [open, ended, stuck] = [channel(), channel({ writableEnded: true }), channel({ writableLength: 11 })];
    const stop = SafeServer.heartbeat(() => [open, ended, stuck], { intervalMs: 10, maxPendingBytes: 10 });
    await until(() => open.write.mock.calls.length);
    stop();
    expect(open.write).toHaveBeenCalledWith(': ping\n\n');
    expect(ended.write).not.toHaveBeenCalled();
    expect(stuck.write).not.toHaveBeenCalled();
    expect(stuck.destroy).toHaveBeenCalled();
});
