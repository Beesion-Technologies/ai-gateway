// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Regression for the move of startTransports onto McpServerTransportsStarter:
// in blz-mcp-restserver, `transports.http` must stay the admin API.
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

jest.mock('../input/McpRestServerAdminHttpAdapter.js', () => mockAdapter('admin'));
jest.mock('../../../blz-ai-gateway/infraestructure/input/mcpServer/McpServerHttpAdapter.js',      () => mockAdapter('mcpHttp'));
jest.mock('../../../blz-ai-gateway/infraestructure/input/mcpServer/McpServerHttpSseAdapter.js',   () => mockAdapter('httpSse'));
jest.mock('../../../blz-ai-gateway/infraestructure/input/mcpServer/McpServerWebSocketAdapter.js', () => mockAdapter('webSocket'));

const McpRestServerFactory = require('./McpRestServerFactory');

beforeEach(() => { mockCreated.length = 0; });

describe('McpRestServerFactory.startTransports', () => {
    test('http → admin API; httpSse/webSocket → MCP adapters; $VAR ports resolved', async () => {
        process.env.TEST_MCP_WS_PORT = '3013';
        const factory = new McpRestServerFactory({ config: { transports: {
            http:      { port: 3011 },
            httpSse:   { port: 3012 },
            webSocket: { port: '$TEST_MCP_WS_PORT' },
        } } });
        const mcpServer = {};

        const listeners = await factory.startTransports(mcpServer);

        expect(listeners.map(l => [l.key, l.adapter.label, l.port])).toEqual([
            ['http', 'admin', 3011], ['httpSse', 'httpSse', 3012], ['webSocket', 'webSocket', 3013],
        ]);
        expect(mockCreated.every(a => a.opts.mcpServer === mcpServer && a.start.mock.calls.length === 1)).toBe(true);
        expect(listeners[1].adapter.opts.name).toBe('mcp-rest-server');
        delete process.env.TEST_MCP_WS_PORT;
    });

    test('no transports → warns, starts nothing', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        await expect(new McpRestServerFactory({ config: {} }).startTransports({})).resolves.toEqual([]);
        expect(warn).toHaveBeenCalledWith('[McpRestServerFactory] No transports configured.');
        expect(mockCreated).toHaveLength(0);
        warn.mockRestore();
    });
});
