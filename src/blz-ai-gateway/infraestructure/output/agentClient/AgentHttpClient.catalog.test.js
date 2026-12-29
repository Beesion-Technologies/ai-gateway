// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// AgentHttpClient against an agent server older than A2A 1.0 paths and the catalog.
const http = require('http');
const AgentHttpClient = require('./AgentHttpClient');

describe('AgentHttpClient discovery', () => {
    let server, base;
    const hits = [];
    beforeAll(async () => {
        server = http.createServer((req, res) => {
            hits.push(req.url);
            if (req.url === '/a/.well-known/agent.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ name: 'a' })); return; }
            res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not Found' }));
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(() => new Promise(r => server.close(r)));

    test('getCard tries agent-card.json first and falls back to agent.json on 404', async () => {
        hits.length = 0;
        await expect(new AgentHttpClient({ url: base }).getCard('a')).resolves.toEqual({ name: 'a' });
        expect(hits).toEqual(['/a/.well-known/agent-card.json', '/a/.well-known/agent.json']);
    });

    test('listCards surfaces the 404 of a server without a catalog (status kept for the gateway)', async () => {
        await expect(new AgentHttpClient({ url: base }).listCards({ limit: 10, offset: 0 })).rejects.toMatchObject({ status: 404 });
        expect(hits.at(-1)).toBe('/agent-cards?limit=10&offset=0');
    });
});
