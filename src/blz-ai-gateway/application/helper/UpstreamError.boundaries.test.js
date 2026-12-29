// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Every boundary the gateway's own consumers go through handles UpstreamError
// the same way: MCP servers answer it as an `isError` result (spec-compliant,
// status in `_meta.upstream`), REST adapters/clients keep the status, and no
// client retries it — it is an answer, re-running the tool would duplicate it.
const UpstreamError          = require('./UpstreamError');
const McpGateway             = require('../core/McpGateway');
const AiGatewayMcpWrapper    = require('../facade/AiGatewayMcpWrapper');
const { isTransientError }   = require('../../../shared/RetryPolicy');
const AiGatewayHttpAdapter   = require('../../infraestructure/input/aiGateway/AiGatewayHttpAdapter');
const AiGatewayClientHttp    = require('../../infraestructure/output/aiGateway/AiGatewayClientHttp');
const McpGatewayHttpAdapter  = require('../../infraestructure/input/mcpGateway/McpGatewayHttpAdapter');
const McpGatewayHttpClient   = require('../../infraestructure/output/mcpGateway/McpGatewayHttpClient');

const upstream401 = () => new UpstreamError({ status: 401, source: 'backend', tool: 'api__createX', wwwAuthenticate: 'Bearer error="invalid_token"' });
const upstream503 = () => new UpstreamError({ status: 503, source: 'backend', tool: 'api__createX' });

beforeAll(() => ['log', 'error', 'warn'].forEach(m => jest.spyOn(console, m).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());

describe('RetryPolicy.isTransientError — upstream answers are never retried', () => {
    test('UpstreamError / gateway body with upstream → not transient, whatever the status', () => {
        expect(isTransientError(upstream503())).toBe(false);
        expect(isTransientError(Object.assign(new Error('HTTP 500: boom'), { upstream: { status: 500 } }))).toBe(false);
        expect(isTransientError({ message: 'x', response: { status: 502, data: { upstream: { status: 502 } } } })).toBe(false);
    });

    test('a plain 5xx is still transient', () => {
        expect(isTransientError(Object.assign(new Error('x'), { status: 503 }))).toBe(true);
    });
});

describe('AiGatewayMcpWrapper (gateway as MCP server)', () => {
    test('upstream error → MCP isError result with _meta.upstream, not a JSON-RPC error', async () => {
        const wrapper = new AiGatewayMcpWrapper({ mcpCallTool: async () => { throw upstream401(); } });
        const result = await wrapper.callTool({ name: 'api__createX', arguments: {} });
        expect(result).toMatchObject({ isError: true, _meta: { upstream: { status: 401, source: 'backend' } } });
        expect(result.content[0].text).toContain('401');
    });

    test('a gateway consuming that MCP server rebuilds the same UpstreamError', async () => {
        const result = upstream401().toMcpResult();
        const gateway = new McpGateway(
            { getConnection: async () => ({ name: 'gw', transport: 'httpsse' }), getClient: async () => ({ callTool: async () => result }) },
            { getTool: async () => ({ name: 'api__createX', annotations: { connection: 'gw' }, inputSchema: {} }) },
            {}
        );
        gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
        const err = await gateway.callTool('api__createX', {}).catch(e => e);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err.httpStatus).toBe(401);
        expect(err.upstream.wwwAuthenticate).toBe('Bearer error="invalid_token"');
    });

    test('other errors still throw', async () => {
        const wrapper = new AiGatewayMcpWrapper({ mcpCallTool: async () => { throw new Error('denied'); } });
        await expect(wrapper.callTool({ name: 't' })).rejects.toThrow('denied');
    });
});

describe('AiGatewayHttpAdapter ⇄ AiGatewayClientHttp', () => {
    let adapter, calls, nextError;

    beforeAll(async () => {
        calls = 0;
        adapter = new AiGatewayHttpAdapter({
            aiGateway: { mcpCallTool: async () => { calls++; throw nextError(); } },
            port: 0, host: '127.0.0.1', swaggerEnabled: false
        });
        await adapter.start();
    });
    afterAll(() => adapter.stop());
    beforeEach(() => { calls = 0; });

    const client = () => new AiGatewayClientHttp({ url: `http://127.0.0.1:${adapter._server.info.port}` });

    test('5xx upstream → UpstreamError for the caller, tool executed once (no retry)', async () => {
        nextError = upstream503;
        const err = await client().mcpCallTool('api__createX', {}).catch(e => e);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err.httpStatus).toBe(503);
        expect(calls).toBe(1);
    });

    test('401 upstream → httpStatus, code and WWW-Authenticate preserved', async () => {
        nextError = upstream401;
        const err = await client().mcpCallTool('api__createX', {}).catch(e => e);
        expect(err).toMatchObject({ httpStatus: 401, code: 'UPSTREAM_UNAUTHORIZED' });
        expect(err.upstream.wwwAuthenticate).toBe('Bearer error="invalid_token"');
    });
});

describe('McpGatewayHttpAdapter ⇄ McpGatewayHttpClient', () => {
    let adapter, calls, nextError;

    beforeAll(async () => {
        calls = 0;
        adapter = new McpGatewayHttpAdapter({
            mcpGateway: { callTool: async () => { calls++; throw nextError(); } },
            port: 0, host: '127.0.0.1', swaggerEnabled: false
        });
        await adapter.start();
    });
    afterAll(() => adapter.stop());
    beforeEach(() => { calls = 0; });

    const client = () => new McpGatewayHttpClient({ url: `http://127.0.0.1:${adapter._server.info.port}` });

    test('401 upstream → same status + WWW-Authenticate, rebuilt as UpstreamError', async () => {
        nextError = upstream401;
        const res = await fetch(`http://127.0.0.1:${adapter._server.info.port}/tools/api__createX/call`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"arguments":{}}'
        });
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');

        const err = await client().callTool('api__createX', {}).catch(e => e);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err.httpStatus).toBe(401);
    });

    test('5xx upstream → tool executed once (no retry)', async () => {
        nextError = upstream503;
        const err = await client().callTool('api__createX', {}).catch(e => e);
        expect(err.httpStatus).toBe(503);
        expect(calls).toBe(1);
    });
});
