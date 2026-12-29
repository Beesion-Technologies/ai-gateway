// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// The caller's bearer is captured by the RPC transports too (not only the HTTP
// REST adapter): HTTP+SSE per POST /rpc, WebSocket from the handshake. It
// travels non-enumerable on the metadata handed to AiGateway.mcpCallTool, and
// on a trusted-service (delegated) call only the forwarded user bearer counts.
const WebSocket = require('ws');

const AiGatewayHttpSseAdapter   = require('./AiGatewayHttpSseAdapter');
const AiGatewayWebSocketAdapter = require('./AiGatewayWebSocketAdapter');
const IdentityResolver          = require('../../../application/helper/IdentityResolver');
const CallerCredentials         = require('../../../application/helper/CallerCredentials');

// token "<user>-<anything>" authenticates as <user>
const authenticationService = {
    authenticate: async (h) => {
        const token = CallerCredentials.bearerFromHeaders(h);
        return token ? { valid: true, principal: { preferred_username: token.split('-')[0], roles: [] } } : { valid: false, reason: 'Unauthorized' };
    }
};

function capturingGateway() {
    const seen = [];
    return {
        seen,
        aiGateway: { mcpCallTool: async (name, args, metadata) => { seen.push(metadata); return { content: [] }; } }
    };
}

describe('IdentityResolver — transportBearer', () => {
    const resolver = new IdentityResolver();

    test('attached (non-enumerable) on a direct call', () => {
        const metadata = resolver.resolve({ principal: { username: 'alice' }, transportBearer: 'alice-tok' });
        expect(CallerCredentials.getBearer(metadata)).toBe('alice-tok');
        expect(JSON.stringify(metadata)).not.toContain('alice-tok');
    });

    test('never on a delegated call: the service token is not the user token', () => {
        const delegated = (rolesOverride) => resolver.resolve({
            principal: { username: 'agent-svc' }, trustedServiceUsernames: ['agent-svc'],
            rolesOverride, transportBearer: 'agent-svc-tok'
        });
        expect(CallerCredentials.getBearer(delegated({ username: 'alice', roles: [] }))).toBeNull();
        expect(CallerCredentials.getBearer(delegated({ username: 'alice', roles: [], __callerAuth: { bearer: 'alice-tok' } }))).toBe('alice-tok');
    });
});

describe('AiGatewayHttpSseAdapter — caller bearer per POST /rpc', () => {
    let adapter, base, gw, sse;

    beforeAll(async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        gw = capturingGateway();
        adapter = new AiGatewayHttpSseAdapter({ aiGateway: gw.aiGateway, port: 0, host: '127.0.0.1', authenticationService, swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._httpServer.address().port}`;
    });

    afterAll(async () => {
        sse?.abort();
        adapter._httpServer.closeAllConnections?.();
        await new Promise(r => adapter._httpServer.close(r));
        console.log.mockRestore();
    });

    async function openSession(token) {
        sse = new AbortController();
        const res = await fetch(`${base}/sse`, { headers: { Authorization: `Bearer ${token}` }, signal: sse.signal });
        return res.headers.get('x-session-id');
    }

    async function rpc(sessionId, token) {
        const before = gw.seen.length;
        await fetch(`${base}/rpc?sessionId=${sessionId}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 1, method: 'mcp.callTool', params: { toolName: 't', args: {} } })
        });
        for (let i = 0; i < 50 && gw.seen.length === before; i++) await new Promise(r => setTimeout(r, 10));
        return gw.seen[gw.seen.length - 1];
    }

    test('the POST bearer is used (a refreshed token works without reopening /sse)', async () => {
        const sessionId = await openSession('alice-old');
        expect(CallerCredentials.getBearer(await rpc(sessionId, 'alice-old'))).toBe('alice-old');
        expect(CallerCredentials.getBearer(await rpc(sessionId, 'alice-new'))).toBe('alice-new');
    });

    test('a POST authenticated as another user keeps the session user\'s bearer', async () => {
        sse?.abort();
        const sessionId = await openSession('alice-1');
        const metadata = await rpc(sessionId, 'bob-1');
        expect(metadata.origin.username).toBe('alice');
        expect(CallerCredentials.getBearer(metadata)).toBe('alice-1');
    });
});

describe('AiGatewayWebSocketAdapter — caller bearer from the handshake', () => {
    let adapter, gw;

    beforeAll(async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        gw = capturingGateway();
        adapter = new AiGatewayWebSocketAdapter({ aiGateway: gw.aiGateway, port: 0, host: '127.0.0.1', authenticationService, asyncapiEnabled: false });
        await adapter.start();
    });

    afterAll(async () => {
        await adapter.stop();
        console.log.mockRestore();
    });

    test('mcp.callTool carries the handshake bearer', async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${adapter._httpServer.address().port}/`, { headers: { Authorization: 'Bearer alice-tok' } });
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        const reply = new Promise(r => ws.once('message', r));
        ws.send(JSON.stringify({ id: 1, method: 'mcp.callTool', params: { toolName: 't', args: {} } }));
        await reply;
        ws.close();

        const metadata = gw.seen[0];
        expect(metadata.origin.username).toBe('alice');
        expect(CallerCredentials.getBearer(metadata)).toBe('alice-tok');
        expect(JSON.stringify(metadata)).not.toContain('alice-tok');
    });
});
