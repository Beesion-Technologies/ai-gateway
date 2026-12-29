// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const McpHttpSseClient = require('./McpHttpSseClient');

describe('McpHttpSseClient — HTTP status of SDK errors', () => {
    test('reads it from the SDK POST error message', () => {
        const err = McpHttpSseClient._withHttpStatus(new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'));
        expect(err.status).toBe(401);
    });

    test('reads it from SseError.code', () => {
        const err = Object.assign(new Error('SSE error'), { name: 'SseError', code: 403 });
        expect(McpHttpSseClient._withHttpStatus(err).status).toBe(403);
    });

    test('leaves JSON-RPC errors alone', () => {
        const err = Object.assign(new Error('MCP error -32602'), { code: -32602 });
        expect(McpHttpSseClient._withHttpStatus(err).status).toBeUndefined();
    });

    test('callTool sends _meta through the SDK client', async () => {
        const client = new McpHttpSseClient({ url: 'http://mcp' });
        client._client = { callTool: jest.fn(async () => ({ content: [] })) };
        await client.callTool('t', { a: 1 }, undefined, { meta: { authorization: 'Bearer u' } });
        expect(client._client.callTool.mock.calls[0][0]).toEqual({ name: 't', arguments: { a: 1 }, _meta: { authorization: 'Bearer u' } });
    });
});
