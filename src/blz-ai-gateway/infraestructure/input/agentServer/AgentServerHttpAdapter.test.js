// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Agent management over HTTP as a browser client (the Management console) uses it: CORS preflight
// for DELETE, and POST /agents/load answering even though saveAgent returns nothing.
const AgentServerHttpAdapter = require('./AgentServerHttpAdapter');

const agentServer = {
    saveAgent: jest.fn(async () => undefined),
    deleteAgent: jest.fn(async () => undefined),
};

describe('agent server HTTP: agent management', () => {
    let adapter, base;
    beforeAll(async () => {
        adapter = new AgentServerHttpAdapter({ agentServer, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._httpServer.address().port}`;
    });
    afterAll(async () => { await adapter.stop(); });

    test('the CORS preflight allows DELETE', async () => {
        const res = await fetch(`${base}/agents/a`, {
            method: 'OPTIONS',
            headers: { Origin: 'http://console.local', 'Access-Control-Request-Method': 'DELETE' }
        });
        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-origin')).toBe('*');
        expect(res.headers.get('access-control-allow-methods')).toEqual(expect.stringContaining('DELETE'));
    });

    test('POST /agents/load answers 200 with an object when saveAgent returns nothing', async () => {
        const config = { name: 'a', skills: [{ id: 's' }] };
        const res = await fetch(`${base}/agents/load`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config)
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({});
        expect(agentServer.saveAgent).toHaveBeenCalledWith(config);
    });

    test('DELETE /agents/{name} answers 204', async () => {
        const res = await fetch(`${base}/agents/a`, { method: 'DELETE' });
        expect(res.status).toBe(204);
        expect(agentServer.deleteAgent).toHaveBeenCalledWith('a');
    });
});
