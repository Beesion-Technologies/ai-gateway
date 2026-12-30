// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { withRetry, isTransientError, isUndeliveredError, isRepeatableRequestError } = require('./RetryPolicy.js');

test('what may have been done is not sent again: only a call that never arrived', () => {
    const undelivered = [Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), new Error('HTTP 400: tasks.send — No active SSE session')];
    const unknown = [Object.assign(new Error('x'), { code: 'ECONNRESET' }), Object.assign(new Error('x'), { status: 503 }), new Error('connection closed unexpectedly'), new Error('socket hang up')];
    for (const err of undelivered) expect([isUndeliveredError(err), isTransientError(err)]).toEqual([true, true]);
    for (const err of unknown) expect([isUndeliveredError(err), isTransientError(err)]).toEqual([false, true]);
    const http = (method, code) => Object.assign(new Error('x'), { code, config: { method } });
    expect(isRepeatableRequestError(http('get', 'ECONNRESET'))).toBe(true);
    expect(isRepeatableRequestError(http('post', 'ECONNRESET'))).toBe(false);
    expect(isRepeatableRequestError(http('post', 'ECONNREFUSED'))).toBe(true);
    expect(isRepeatableRequestError(http('get', 'ECONNABORTED'))).toBe(false);
});

test('a tool call answered with a 5xx reaches the MCP server once; a list is retried', async () => {
    const http = require('http');
    const McpHttpClient = require('../blz-ai-gateway/infraestructure/output/mcpClient/McpHttpClient.js');
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => { body += d; }).on('end', () => { seen.push(JSON.parse(body).method); res.writeHead(503); res.end('busy'); });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const client = new McpHttpClient({ url: `http://127.0.0.1:${server.address().port}/mcp` });
    await expect(client.callTool('pay', {})).rejects.toMatchObject({ status: 503 });
    await expect(client.listTools()).rejects.toMatchObject({ status: 503 });
    expect(seen).toEqual(['tools/call', 'tools/list', 'tools/list', 'tools/list']);
    await new Promise(r => { server.closeAllConnections(); server.close(r); });
});
