// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const CallerCredentials = require('./CallerCredentials');
const IdentityResolver  = require('./IdentityResolver');
const McpGateway        = require('../core/McpGateway');
const AgentGateway      = require('../core/AgentGateway');
const McpHttpClient     = require('../../infraestructure/output/mcpClient/McpHttpClient');

describe('CallerCredentials', () => {
    test('bearerFromHeaders reads Authorization: Bearer (any case)', () => {
        expect(CallerCredentials.bearerFromHeaders({ authorization: 'Bearer abc.def' })).toBe('abc.def');
        expect(CallerCredentials.bearerFromHeaders({ Authorization: 'bearer xyz' })).toBe('xyz');
        expect(CallerCredentials.bearerFromHeaders({ authorization: 'Basic dTpw' })).toBeNull();
        expect(CallerCredentials.bearerFromHeaders({})).toBeNull();
    });

    test('attached bearer never serializes nor survives a spread', () => {
        const metadata = CallerCredentials.attach({ origin: { username: 'alice' } }, { bearer: 'tok' });
        expect(CallerCredentials.getBearer(metadata)).toBe('tok');
        expect(JSON.stringify(metadata)).not.toContain('tok');
        expect(Object.keys(metadata)).toEqual(['origin']);
        expect(CallerCredentials.getBearer({ ...metadata })).toBeNull();
    });

    test('copy carries the bearer onto a re-built metadata object', () => {
        const source = CallerCredentials.attach({ a: 1 }, { bearer: 'tok' });
        const target = CallerCredentials.copy(source, { ...source, traceparent: 'tp' });
        expect(CallerCredentials.getBearer(target)).toBe('tok');
        expect(CallerCredentials.copy({}, { b: 1 })).toEqual({ b: 1 });
    });
});

describe('IdentityResolver — forwarded bearer', () => {
    const resolver = new IdentityResolver();
    const rolesOverride = { roles: ['reader'], username: 'alice', [CallerCredentials.ENVELOPE_KEY]: { bearer: 'user-tok' } };

    test('honored from a trusted service', () => {
        const metadata = resolver.resolve({
            principal: { username: 'agent-svc' }, rolesOverride, trustedServiceUsernames: ['agent-svc']
        });
        expect(metadata.origin.username).toBe('alice');
        expect(CallerCredentials.getBearer(metadata)).toBe('user-tok');
        expect(JSON.stringify(metadata)).not.toContain('user-tok');
    });

    test('ignored from an untrusted connection', () => {
        const metadata = resolver.resolve({ principal: { username: 'mallory' }, rolesOverride, trustedServiceUsernames: ['agent-svc'] });
        expect(CallerCredentials.getBearer(metadata)).toBeNull();
    });
});

describe('McpGateway.callTool — propagateAuth', () => {
    function setup(connection) {
        const client = {
            callTool: jest.fn(async () => ({ content: [], isError: false })),
            callToolWithAuth: jest.fn(async () => ({ content: [], isError: false }))
        };
        const connectionService = { getConnection: jest.fn(async () => connection), getClient: jest.fn(async () => client) };
        const mcpRepository = { getTool: jest.fn(async () => ({ name: 'api__getUser', annotations: { connection: 'api' }, inputSchema: {} })) };
        const gateway = new McpGateway(connectionService, mcpRepository, {});
        gateway.setAccessPolicy(false);
        return { gateway, client };
    }
    const withBearer = () => CallerCredentials.attach({ origin: { roles: ['r'] } }, { bearer: 'user-tok' });

    test('http: sends the bearer as a per-call Authorization header', async () => {
        const { gateway, client } = setup({ name: 'api', prefix: 'api__', transport: 'http', propagateAuth: true });
        await gateway.callTool('api__getUser', { id: '1' }, withBearer());
        expect(client.callTool).toHaveBeenCalledWith('getUser', { id: '1' }, undefined, {
            headers: { Authorization: 'Bearer user-tok' }, meta: { authorization: 'Bearer user-tok' }
        });
    });

    test.each(['httpsse', 'websocket'])('%s: sends the bearer as _meta.authorization', async (transport) => {
        const { gateway, client } = setup({ name: 'api', prefix: 'api__', transport, propagateAuth: true });
        await gateway.callTool('api__getUser', { id: '1' }, withBearer());
        expect(client.callTool).toHaveBeenCalledWith('getUser', { id: '1' }, undefined, { meta: { authorization: 'Bearer user-tok' } });
        expect(client.callToolWithAuth).not.toHaveBeenCalled();
    });

    test('stdio: _meta goes in the options object', async () => {
        const { gateway, client } = setup({ name: 'api', prefix: 'api__', transport: 'stdio', propagateAuth: true });
        await gateway.callTool('api__getUser', { id: '1' }, withBearer());
        expect(client.callTool).toHaveBeenCalledWith('getUser', { id: '1' }, { meta: { authorization: 'Bearer user-tok' } });
    });

    test('connection without propagateAuth never forwards the bearer', async () => {
        const { gateway, client } = setup({ name: 'api', prefix: 'api__', transport: 'http' });
        await gateway.callTool('api__getUser', { id: '1' }, withBearer());
        expect(client.callTool).toHaveBeenCalledWith('getUser', { id: '1' });
    });

    test('no bearer on the metadata → plain call', async () => {
        const { gateway, client } = setup({ name: 'api', prefix: 'api__', transport: 'http', propagateAuth: true });
        await gateway.callTool('api__getUser', { id: '1' }, { origin: { roles: ['r'] } });
        expect(client.callTool).toHaveBeenCalledWith('getUser', { id: '1' });
    });
});

describe('AgentGateway — caller auth envelope', () => {
    function setup(connection) {
        const client = { sendTask: jest.fn(async p => p), replyTask: jest.fn(async (id, p) => p) };
        const connectionService = { getConnection: jest.fn(async () => connection), getClient: jest.fn(async () => client) };
        const agentRepository = { get: jest.fn(async () => ({ metadata: { connection: 'agents' } })) };
        const gateway = new AgentGateway(connectionService, agentRepository);
        gateway.setAccessPolicy(false);
        return { gateway, client };
    }
    const withBearer = () => CallerCredentials.attach({}, { bearer: 'user-tok' });

    test('sendTask/replyTask add __callerAuth when the agent connection has propagateAuth', async () => {
        const { gateway, client } = setup({ name: 'agents', propagateAuth: true });
        await gateway.sendTask('a', { message: { parts: [] } }, withBearer());
        await gateway.replyTask('a', 't1', { message: { parts: [] } }, withBearer());
        expect(client.sendTask.mock.calls[0][0].__callerAuth).toEqual({ bearer: 'user-tok' });
        expect(client.replyTask.mock.calls[0][1].__callerAuth).toEqual({ bearer: 'user-tok' });
    });

    test('no envelope without propagateAuth', async () => {
        const { gateway, client } = setup({ name: 'agents' });
        await gateway.sendTask('a', { message: { parts: [] } }, withBearer());
        expect(client.sendTask.mock.calls[0][0]).not.toHaveProperty('__callerAuth');
    });
});

describe('McpHttpClient — per-call headers', () => {
    test('per-call Authorization replaces the static one (case-insensitive)', async () => {
        const client = new McpHttpClient({ url: 'http://mcp', headers: { authorization: 'Bearer service' } });
        const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
            ok: true, json: async () => ({ result: { content: [] } })
        });
        try {
            await client.callTool('x', {}, undefined, { headers: { Authorization: 'Bearer user' } });
            const headers = fetchMock.mock.calls[0][1].headers;
            expect(headers.Authorization).toBe('Bearer user');
            expect(headers.authorization).toBeUndefined();
            await client.callTool('x', {});
            expect(fetchMock.mock.calls[1][1].headers.authorization).toBe('Bearer service');
        } finally {
            fetchMock.mockRestore();
        }
    });
});
