// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AiGatewayDispatcher = require('./AiGatewayDispatcher');
const RequestContext = require('../../../application/helper/RequestContext');

function dispatcherSeeing() {
    const seen = [];
    const ai = {
        mcpListConnectionNames: async () => { await Promise.resolve(); seen.push(RequestContext.get()); return ['a']; },
        mcpGetConnection: async () => { const err = new Error('nope'); err.httpStatus = 404; err.code = 'NOT_FOUND'; throw err; },
    };
    return { dispatcher: new AiGatewayDispatcher(ai), seen };
}

describe('AiGatewayDispatcher — request context', () => {
    test('runs each message in its own context and echoes the correlation id', async () => {
        const { dispatcher, seen } = dispatcherSeeing();
        const res = await dispatcher.handle({ id: 1, method: 'mcp.listConnectionNames' }, {}, { transport: 'websocket', correlationId: 'from-transport' });
        expect(res).toEqual({ id: 1, result: ['a'], correlationId: 'from-transport' });
        expect(seen[0]).toEqual({ correlationId: 'from-transport', transport: 'websocket', route: 'mcp.listConnectionNames' });
    });

    test('falls back to the message correlationId, then to a new one', async () => {
        const { dispatcher } = dispatcherSeeing();
        const fromMsg = await dispatcher.handle({ id: 2, method: 'mcp.listConnectionNames', correlationId: 'from-msg' });
        const generated = await dispatcher.handle({ id: 3, method: 'mcp.listConnectionNames', correlationId: 'not safe!' });
        expect(fromMsg.correlationId).toBe('from-msg');
        expect(generated.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    });

    test('errors keep their shape and also carry the correlation id', async () => {
        const { dispatcher } = dispatcherSeeing();
        const res = await dispatcher.handle({ id: 4, method: 'mcp.getConnection', params: { name: 'x' } }, {}, { correlationId: 'err-1' });
        expect(res).toEqual({ id: 4, error: 'nope', code: 'NOT_FOUND', httpStatus: 404, correlationId: 'err-1' });
    });
});
