// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Agent server discovery over HTTP: A2A 1.0 card path, the pre-1.0 alias and the
// /agent-cards catalog an agent registry reads; agents.listCards over RPC.
const AgentServerHttpAdapter = require('./AgentServerHttpAdapter');
const AgentServerDispatcher = require('./AgentServerDispatcher');

const cards = { a: { name: 'a', skills: [] }, b: { name: 'b', skills: [] } };
const agentServer = {
    getCard: jest.fn(async (n) => { if (!cards[n]) throw new Error(`Config not found for agent "${n}"`); return cards[n]; }),
    listCards: jest.fn(async ({ limit = 100, offset = 0 } = {}) => ({ items: Object.values(cards), total: 2, limit: Number(limit), offset: Number(offset) })),
};

describe('agent server catalog', () => {
    let adapter, base;
    beforeAll(async () => {
        adapter = new AgentServerHttpAdapter({ agentServer, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._httpServer.address().port}`;
    });
    afterAll(async () => { await adapter.stop(); });

    test('serves the card at /.well-known/agent-card.json and at the agent.json alias', async () => {
        for (const file of ['agent-card.json', 'agent.json']) {
            const res = await fetch(`${base}/a/.well-known/${file}`);
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual(cards.a);
        }
        expect((await fetch(`${base}/zzz/.well-known/agent-card.json`)).status).toBe(404);
    });

    test('GET /agent-cards lists the catalog with paging', async () => {
        const res = await fetch(`${base}/agent-cards?limit=10&offset=0`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ items: [cards.a, cards.b], total: 2, limit: 10, offset: 0 });
        expect(agentServer.listCards).toHaveBeenCalledWith({ limit: '10', offset: '0' });
    });

    test('agents.listCards over RPC', async () => {
        const res = await new AgentServerDispatcher(agentServer).handle({ id: 1, method: 'agents.listCards', params: { limit: 5 } });
        expect(res).toEqual({ id: 1, result: expect.objectContaining({ total: 2 }) });
    });
});
