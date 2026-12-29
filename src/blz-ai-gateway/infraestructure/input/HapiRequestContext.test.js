// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Hapi = require('@hapi/hapi');
const { PassThrough } = require('stream');
const HapiRequestContext = require('./HapiRequestContext');
const RequestContext = require('../../application/helper/RequestContext');

function server() {
    const s = Hapi.server();
    HapiRequestContext.install(s, { transport: 'http' });
    return s;
}

describe('HapiRequestContext', () => {
    test('handler runs inside a context; the id is echoed as X-Request-Id', async () => {
        const s = server();
        s.route({
            method: 'GET', path: '/ctx/{id}',
            handler: async () => {
                await new Promise(r => setTimeout(r, 1));
                return RequestContext.get();
            },
        });
        const res = await s.inject({ method: 'GET', url: '/ctx/7', headers: { 'x-request-id': 'client-42' } });
        expect(res.statusCode).toBe(200);
        expect(res.headers['x-request-id']).toBe('client-42');
        expect(res.result).toEqual({ correlationId: 'client-42', transport: 'http', route: 'GET /ctx/{id}' });
    });

    test('generates an id when the caller sends none or an unsafe one', async () => {
        const s = server();
        s.route({ method: 'GET', path: '/x', handler: () => RequestContext.correlationId() });
        const none = await s.inject('/x');
        const unsafe = await s.inject({ url: '/x', headers: { 'x-request-id': 'bad id\r\n' } });
        for (const res of [none, unsafe]) {
            expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
            expect(res.result).toBe(res.headers['x-request-id']);
        }
    });

    test('error responses (boom) and 404s also carry the header', async () => {
        const s = server();
        s.route({ method: 'GET', path: '/fail', handler: () => { throw new Error('boom'); } });
        const failed = await s.inject({ url: '/fail', headers: { 'x-request-id': 'r-500' } });
        const missing = await s.inject({ url: '/nope', headers: { 'x-request-id': 'r-404' } });
        expect(failed.statusCode).toBe(500);
        expect(failed.headers['x-request-id']).toBe('r-500');
        expect(missing.statusCode).toBe(404);
        expect(missing.headers['x-request-id']).toBe('r-404');
    });

    test('a stream written after the handler returns still sees the context (SSE)', async () => {
        const s = server();
        s.route({
            method: 'GET', path: '/sse',
            handler: (_req, h) => {
                const stream = new PassThrough();
                setTimeout(() => { stream.write(`id=${RequestContext.correlationId()}`); stream.end(); }, 5);
                return h.response(stream).type('text/event-stream');
            },
        });
        const res = await s.inject({ url: '/sse', headers: { 'x-request-id': 'stream-1' } });
        expect(res.payload).toBe('id=stream-1');
    });

    test('array route definitions are wrapped too', async () => {
        const s = server();
        s.route([
            { method: 'GET', path: '/a', handler: () => RequestContext.correlationId() },
            { method: 'GET', path: '/b', handler: () => RequestContext.get().route },
        ]);
        expect((await s.inject({ url: '/a', headers: { 'x-request-id': 'arr' } })).result).toBe('arr');
        expect((await s.inject('/b')).result).toBe('GET /b');
    });
});
