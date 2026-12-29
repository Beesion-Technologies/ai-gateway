// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const UpstreamError = require('./UpstreamError');
const McpGateway    = require('../core/McpGateway');
const Orchestrator  = require('../core/Orchestrator');
const CallerCredentials = require('./CallerCredentials');

describe('UpstreamError', () => {
    test('keeps the upstream status, code and WWW-Authenticate', () => {
        const err = new UpstreamError({ status: 401, source: 'backend', tool: 'api__getUser', wwwAuthenticate: 'Bearer error="invalid_token"' });
        expect(err.httpStatus).toBe(401);
        expect(err.code).toBe('UPSTREAM_UNAUTHORIZED');
        expect(err.headers).toEqual({ 'WWW-Authenticate': 'Bearer error="invalid_token"' });
        expect(err.toResponseBody()).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', isError: true, upstream: { status: 401, source: 'backend' } });
        expect(err.toToolResult()).toMatchObject({ isError: true, upstream: { status: 401 } });
    });

    test('a non-HTTP status maps to 502', () => {
        expect(new UpstreamError({ status: 0 }).httpStatus).toBe(502);
    });
});

describe('McpGateway.callTool — upstream errors', () => {
    function setup(client, connection = { name: 'api', prefix: 'api__', transport: 'http' }) {
        const connectionService = {
            getConnection: jest.fn(async () => connection),
            getClient: jest.fn(async () => client)
        };
        const mcpRepository = { getTool: jest.fn(async () => ({ name: 'api__getUser', annotations: { connection: 'api' }, inputSchema: {} })) };
        const gw = new McpGateway(connectionService, mcpRepository, {});
        gw.setAccessPolicy(false);
        return gw;
    }

    test('backend status in _meta.upstream → UpstreamError with the same status', async () => {
        const gateway = setup({ callTool: async () => ({
            isError: true,
            content: [{ type: 'text', text: 'Error: HTTP 401: expired' }],
            _meta: { upstream: { status: 401, source: 'backend', wwwAuthenticate: 'Bearer' } }
        }) });
        const err = await gateway.callTool('api__getUser', {}).catch(e => e);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err.httpStatus).toBe(401);
        expect(err.upstream).toEqual({ status: 401, source: 'backend', wwwAuthenticate: 'Bearer', tool: 'api__getUser' });
        expect(err.message).toBe('HTTP 401: expired');
    });

    const reject401 = { callTool: async () => { throw Object.assign(new Error('MCP HTTP error 401'), { status: 401, wwwAuthenticate: 'Bearer' }); } };
    const withBearer = () => CallerCredentials.attach({}, { bearer: 'user-tok' });

    test('MCP transport 401 on the caller token (http + propagateAuth) → 401 for the consumer', async () => {
        const gateway = setup(reject401, { name: 'api', prefix: 'api__', transport: 'http', propagateAuth: true });
        const err = await gateway.callTool('api__getUser', {}, withBearer()).catch(e => e);
        expect(err.httpStatus).toBe(401);
        expect(err.upstream).toEqual({ status: 401, source: 'mcp-server', tool: 'api__getUser', wwwAuthenticate: 'Bearer' });
    });

    test('MCP transport 401 on the gateway own credential (e.g. httpsse) → 502, real status in upstream', async () => {
        const gateway = setup(reject401, { name: 'api', prefix: 'api__', transport: 'httpsse', propagateAuth: true });
        const err = await gateway.callTool('api__getUser', {}, withBearer()).catch(e => e);
        expect(err.httpStatus).toBe(502);
        expect(err.code).toBe('UPSTREAM_ERROR');
        expect(err.upstream).toEqual({ status: 401, source: 'mcp-server', tool: 'api__getUser' });
        expect(err.headers).toEqual({});
    });

    test('MCP transport 5xx → same status', async () => {
        const gateway = setup({ callTool: async () => { throw Object.assign(new Error('boom'), { status: 503 }); } });
        expect((await gateway.callTool('api__getUser', {}).catch(e => e)).httpStatus).toBe(503);
    });

    test('error result without upstream status stays a plain result; other throws pass through', async () => {
        const plain = { isError: true, content: [{ type: 'text', text: 'Error: bad tool' }] };
        await expect(setup({ callTool: async () => plain }).callTool('api__getUser', {})).resolves.toBe(plain);
        await expect(setup({ callTool: async () => { throw new Error('boom'); } }).callTool('api__getUser', {})).rejects.toThrow('boom');
    });
});

describe('Orchestrator.callTool — upstream error for the agent loop', () => {
    test('returns the error as a tool result carrying `upstream`', async () => {
        const upstreamErr = new UpstreamError({ status: 401, source: 'backend', tool: 'api__getUser' });
        const orchestrator = Object.create(Orchestrator.prototype);
        orchestrator._authorizationService = null;
        orchestrator._telemetry = null;
        orchestrator._taskSpans = new Map();
        orchestrator._addTrace = jest.fn(async () => {});
        orchestrator._resolveToolConnectionInfo = jest.fn(async () => null);
        orchestrator._mcpGateway = { callTool: jest.fn(async () => { throw upstreamErr; }) };
        jest.spyOn(console, 'log').mockImplementation(() => {});

        const result = await orchestrator.callTool('t1', 'api__getUser', {}, {});

        expect(result).toMatchObject({ isError: true, upstream: { status: 401 } });
        expect(orchestrator._addTrace).toHaveBeenCalledWith('t1', 'mcp_error', expect.objectContaining({ upstream: upstreamErr.upstream }));
        console.log.mockRestore();
    });
});
