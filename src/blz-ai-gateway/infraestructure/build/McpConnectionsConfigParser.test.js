// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpConnectionsConfigParser = require('./McpConnectionsConfigParser');

describe('McpConnectionsConfigParser — headers / timeout', () => {
    const parser = new McpConnectionsConfigParser();

    test('Shape A: copies headers and timeout for url-based transports', () => {
        const [conn] = parser.parseMcp({ mcpServers: {
            api: { transport: 'http', url: 'http://mcp', headers: { Authorization: 'Bearer $TOKEN', 'X-Num': 1 }, timeout: '30000' }
        } });
        expect(conn.headers).toEqual({ Authorization: 'Bearer $TOKEN', 'X-Num': '1' });
        expect(conn.timeout).toBe(30000);
    });

    test('Shape B: copies headers and timeout', () => {
        const [conn] = parser.parseMcp({ mcpConnections: [
            { name: 'api', transport: 'httpsse', url: 'http://mcp', headers: { 'X-Api-Key': '$KEY' }, timeout: 5000 }
        ] });
        expect(conn.headers).toEqual({ 'X-Api-Key': '$KEY' });
        expect(conn.timeout).toBe(5000);
    });

    test('agent connections get them too', () => {
        const [conn] = parser.parseAgent({ agentServers: {
            agent: { transport: 'websocket', url: 'ws://agent', headers: { Authorization: 'Basic x' }, timeout: 1000 }
        } });
        expect(conn.headers).toEqual({ Authorization: 'Basic x' });
        expect(conn.timeout).toBe(1000);
    });

    test('stdio ignores headers but keeps timeout; $VAR timeout left for env resolution', () => {
        const [conn] = parser.parseMcp({ mcpServers: {
            local: { command: 'node', headers: { A: 'b' }, timeout: '$MCP_TIMEOUT' }
        } });
        expect(conn).not.toHaveProperty('headers');
        expect(conn.timeout).toBe('$MCP_TIMEOUT');
    });

    test('omitted options stay omitted', () => {
        const [conn] = parser.parseMcp({ mcpServers: { api: { transport: 'http', url: 'http://mcp' } } });
        expect(conn).not.toHaveProperty('headers');
        expect(conn).not.toHaveProperty('timeout');
    });

    test('rejects invalid headers / timeout', () => {
        expect(() => parser.parseMcp({ mcpServers: { api: { transport: 'http', url: 'u', headers: ['x'] } } })).toThrow(/headers/);
        expect(() => parser.parseMcp({ mcpServers: { api: { transport: 'http', url: 'u', timeout: 0 } } })).toThrow(/timeout/);
    });
});
