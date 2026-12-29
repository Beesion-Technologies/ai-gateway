// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Every adapter is replaced by a recorder: these tests check which adapter
// serves which transport and with what options, without opening sockets.
const mockCreated = [];
function mockAdapter(label) {
    return jest.fn().mockImplementation(function (opts) {
        this.label = label;
        this.opts  = opts;
        this.start = jest.fn().mockResolvedValue();
        this.stop  = jest.fn().mockResolvedValue();
        mockCreated.push(this);
    });
}

jest.mock('../input/mcpServer/McpServerHttpAdapter.js',      () => mockAdapter('mcpHttp'));
jest.mock('../input/mcpServer/McpServerHttpSseAdapter.js',   () => mockAdapter('httpSse'));
jest.mock('../input/mcpServer/McpServerWebSocketAdapter.js', () => mockAdapter('webSocket'));

const { startMcpTransports, resolveTransports } = require('./McpServerTransportsStarter');

beforeEach(() => { mockCreated.length = 0; });

describe('resolveTransports', () => {
    test('nothing configured → empty', () => {
        expect(resolveTransports(undefined)).toEqual([]);
        expect(resolveTransports({})).toEqual([]);
    });

    test('defaults host, accepts string ports (env vars), keeps start order', () => {
        const r = resolveTransports({ webSocket: { port: '8082' }, http: { port: 8080, host: '127.0.0.1' } });
        expect(r.map(({ key, host, port }) => ({ key, host, port }))).toEqual([
            { key: 'http',      host: '127.0.0.1', port: 8080 },
            { key: 'webSocket', host: '0.0.0.0',   port: 8082 },
        ]);
    });

    test('enabled: false (boolean or env string) skips the transport', () => {
        const r = resolveTransports({ http: { port: 8080, enabled: false }, httpSse: { port: 8081, enabled: 'false' }, webSocket: { port: 8082 } });
        expect(r.map(e => e.key)).toEqual(['webSocket']);
    });

    test('a disabled transport may reuse a port without conflict', () => {
        expect(() => resolveTransports({ http: { port: 8080, enabled: false }, httpSse: { port: 8080 } })).not.toThrow();
    });

    test.each([undefined, '', 'abc', 0, 70000, 80.5])('invalid port %p → error naming the transport', (port) => {
        expect(() => resolveTransports({ httpSse: { port } })).toThrow(/transports\.httpSse\.port/);
    });

    test('same port on two transports → error naming both', () => {
        expect(() => resolveTransports({ http: { port: 8080 }, webSocket: { port: '8080' } }))
            .toThrow(/transports\.http and transports\.webSocket both use port 8080/);
    });
});

describe('startMcpTransports', () => {
    const mcpServer = { name: 'fake' };

    test('nothing configured → [] and no adapter built', async () => {
        await expect(startMcpTransports({ mcpServer })).resolves.toEqual([]);
        expect(mockCreated).toHaveLength(0);
    });

    test('http defaults to the MCP JSON-RPC adapter; every adapter gets the shared server and its options', async () => {
        const listeners = await startMcpTransports({
            mcpServer,
            name: 'MsOrders',
            version: '2.0.0',
            transports: {
                http:      { port: 8080, swagger: { enabled: false } },
                httpSse:   { port: 8081, swagger: { specPath: '/x/sse.yaml' } },
                webSocket: { port: 8082, host: '127.0.0.1' },
            },
        });

        expect(listeners.map(l => [l.key, l.adapter.label, l.port])).toEqual([
            ['http', 'mcpHttp', 8080], ['httpSse', 'httpSse', 8081], ['webSocket', 'webSocket', 8082],
        ]);
        for (const l of listeners) {
            expect(l.adapter.opts.mcpServer).toBe(mcpServer);
            expect(l.adapter.opts.name).toBe('MsOrders');
            expect(l.adapter.opts.version).toBe('2.0.0');
            expect(l.adapter.start).toHaveBeenCalledTimes(1);
        }
        expect(listeners[0].adapter.opts).toMatchObject({ host: '0.0.0.0', swaggerEnabled: false });
        expect(listeners[1].adapter.opts).toMatchObject({ swaggerEnabled: true, swaggerSpecPath: '/x/sse.yaml' });
        expect(listeners[2].adapter.opts).toMatchObject({ host: '127.0.0.1', asyncapiEnabled: true });
    });

    test('httpAdapter overrides the class serving http (admin API case)', async () => {
        const Admin = mockAdapter('admin');
        const [l] = await startMcpTransports({ mcpServer, transports: { http: { port: 8080 } }, httpAdapter: Admin });
        expect(l.adapter.label).toBe('admin');
    });

    test('invalid config → throws before any adapter is built', async () => {
        await expect(startMcpTransports({ mcpServer, transports: { http: { port: 8080 }, httpSse: { port: 8080 } } }))
            .rejects.toThrow(/both use port 8080/);
        expect(mockCreated).toHaveLength(0);
    });

    test('a listener failing to start stops the ones that did start, and reports which one failed', async () => {
        const Failing = jest.fn().mockImplementation(function () {
            this.start = jest.fn().mockRejectedValue(new Error('listen EADDRINUSE'));
            this.stop  = jest.fn().mockResolvedValue();
        });

        await expect(startMcpTransports({
            mcpServer,
            transports: { http: { port: 8080 }, httpSse: { port: 8081 }, webSocket: { port: 8082 } },
            httpAdapter: Failing,
        })).rejects.toThrow('transports.http (port 8080) failed to start: listen EADDRINUSE');

        const [sse, ws] = mockCreated;
        expect(sse.stop).toHaveBeenCalledTimes(1);
        expect(ws.stop).toHaveBeenCalledTimes(1);
        expect(Failing.mock.instances[0].stop).not.toHaveBeenCalled();
    });
});
