// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const McpWebSocketReverseClient = require('./McpWebSocketReverseClient');

function fakeWs() {
    const listeners = {};
    return {
        readyState: 1,
        sentMessages: [],
        send(raw) { this.sentMessages.push(JSON.parse(raw)); },
        on(event, cb) { listeners[event] = cb; },
        removeListener() {},
        _emitMessage(msg) { listeners.message?.(Buffer.from(JSON.stringify(msg))); },
    };
}

function fakeSessionService(ws) {
    return {
        getSessionWs: jest.fn(() => ({ sessionId: 's1', ws })),
        firstAvailableSessionWs: jest.fn(() => ({ sessionId: 's1', ws })),
    };
}

describe('McpWebSocketReverseClient', () => {
    test('callTool sends the tools/call RPC with the traceparent from metadata', async () => {
        const ws = fakeWs();
        const client = new McpWebSocketReverseClient({ sessionService: fakeSessionService(ws), metadata: { origin: { sessionId: 's1' } } });

        const promise = client.callTool('getInvoice', { id: '1' }, { traceparent: '00-abc-def-01' });
        const sent = ws.sentMessages[0];
        expect(sent.method).toBe('tools/call');
        expect(sent.params).toEqual({ name: 'getInvoice', arguments: { id: '1' }, traceparent: '00-abc-def-01' });

        ws._emitMessage({ jsonrpc: '2.0', id: sent.id, result: { content: [], isError: false } });
        await expect(promise).resolves.toEqual({ content: [], isError: false });
    });

    test('callTool sends traceparent: null when no metadata is given', async () => {
        const ws = fakeWs();
        const client = new McpWebSocketReverseClient({ sessionService: fakeSessionService(ws), metadata: { origin: { sessionId: 's1' } } });

        const promise = client.callTool('getInvoice', { id: '1' });
        const sent = ws.sentMessages[0];
        expect(sent.params.traceparent).toBeNull();

        ws._emitMessage({ jsonrpc: '2.0', id: sent.id, result: { content: [], isError: false } });
        await promise;
    });

    test('without a session of its own, a caller never runs on another user\'s', async () => {
        const ws = fakeWs();
        const client = new McpWebSocketReverseClient({ sessionService: fakeSessionService(ws), metadata: { origin: { username: 'ana', sessionId: null } } });

        await expect(client.callTool('git__push', {})).rejects.toMatchObject({ httpStatus: 403, code: 'SESSION_REQUIRED' });
        await expect(client.readResource('file:///x')).rejects.toMatchObject({ code: 'SESSION_REQUIRED' });
        await expect(client.getPrompt('p')).rejects.toMatchObject({ code: 'SESSION_REQUIRED' });
        expect(ws.sentMessages).toEqual([]);
    });
});
