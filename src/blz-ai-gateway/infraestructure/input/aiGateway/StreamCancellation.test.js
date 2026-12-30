// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter.js');
const http = require('http');

test.each([
    ['/v1/chat/completions', { model: 'm', stream: true, messages: [{ role: 'user', content: 'x' }] }],
    ['/v1/messages', { model: 'm', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }],
    ['/v1/responses', { model: 'm', stream: true, input: 'x' }],
])('%s: when the client leaves, the generation is cancelled', async (path, body) => {
    let cancelled = 0;
    const events = { [Symbol.asyncIterator]() { return this; }, n: 0, async next() { return this.n++ ? new Promise(() => {}) : { done: false, value: { type: 'text', text: 'a' } }; }, async return() { cancelled++; return { done: true }; } };
    const ai = new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : k === 'llmResolveModel' ? async () => ({ id: 'm', adapterId: 'A', providerModel: 'm', type: 'chat' }) : k === 'llmStream' ? async () => events : async () => ({})) });
    const adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1' });
    await adapter.start();
    try {
        const text = JSON.stringify(body);
        await new Promise((resolve, reject) => {
            const req = http.request({ port: adapter._server.info.port, host: '127.0.0.1', method: 'POST', path, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
                if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
                res.on('error', () => {});
                res.once('data', () => { req.destroy(); setTimeout(resolve, 100); });
            });
            req.on('error', () => {});
            req.end(text);
        });
        expect(cancelled).toBeGreaterThan(0);
    } finally { await adapter.stop(); }
});
