// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// End to end over the network: a real AgentServer behind its HTTP and HTTP+SSE
// transports, and the registry side (AgentGateway + ConnectionService + the real
// agent clients) — refresh, publication on save/delete, unregister.
const AgentServer = require('../../../blz-agent-server/application/AgentServer.js');
const AgentServerHttpAdapter = require('../input/agentServer/AgentServerHttpAdapter.js');
const AgentServerHttpSseAdapter = require('../input/agentServer/AgentServerHttpSseAdapter.js');
const AgentGateway = require('../../application/core/AgentGateway.js');
const ConnectionService = require('../../application/core/ConnectionService.js');
const MemoryDocumentRepository = require('../output/repository/document/MemoryDocumentRepository.js');
const AgentHttpClient = require('../output/agentClient/AgentHttpClient.js');
const AgentHttpSseClient = require('../output/agentClient/AgentHttpSseClient.js');
const Helpers = require('@beesionllc/commons').Helpers;

function configRepo(configs) {
    const store = new Map(configs.map(c => [c.name, c]));
    return {
        get: async (n) => store.get(n) ?? null,
        save: async (c) => { store.set(c.name, c); },
        delete: async (n) => { store.delete(n); },
        search: async ({ limit = 20, offset = 0 } = {}) => {
            const all = [...store.values()].sort((a, b) => a.name.localeCompare(b.name));
            return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
        },
    };
}
const agent = (name, version = '1.0.0') => ({ name, description: `${name} agent`, version, skills: [{ id: `${name}-s`, description: 'x' }] });

describe.each([
    ['http', AgentServerHttpAdapter, (url) => new AgentHttpClient({ url })],
    ['httpsse', AgentServerHttpSseAdapter, (url) => new AgentHttpSseClient({ url })],
])('A2A registry end to end over %s', (transport, Adapter, makeClient) => {
    let server, adapter, gateway, cards, logSpy;
    const asServer = { origin: { username: 'srv', roles: [] } };

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        cards = new MemoryDocumentRepository();
        const connectionService = new ConnectionService(new MemoryDocumentRepository(), Helpers);
        gateway = new AgentGateway(connectionService, cards);
        gateway.setAccessPolicy(false);
        gateway.addTransport(transport, (cfg) => makeClient(cfg.url));

        // The agent server publishes straight into the registry (stands in for the gateway RPC).
        const registry = { publish: (update) => gateway.publishAgents('srv', update, asServer) };
        server = new AgentServer({ agentRepository: configRepo([agent('alpha'), agent('beta')]), executionService: {}, agentExecution: {}, registry });
        adapter = new Adapter({ agentServer: server, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        const port = adapter._httpServer.address().port;
        await gateway.addConnection({ name: 'srv', transport, url: `http://127.0.0.1:${port}`, domain: 'blazedpath' });
    });
    afterAll(async () => {
        const client = await gateway.client('srv').catch(() => null);
        await client?.close?.();
        await adapter.stop();
        logSpy.mockRestore();
    });

    test('refresh registers the whole catalog read from the agent server', async () => {
        const result = await gateway.refreshConnection('srv');
        expect(result).toMatchObject({ registered: ['alpha', 'beta'], removed: [], failed: [] });
        const alpha = await cards.get('alpha');
        expect(alpha.annotations).toMatchObject({ connection: 'srv', domain: 'blazedpath' });
    });

    test('saving and deleting an agent on the server updates the registry', async () => {
        await server.saveAgent(agent('gamma', '2.0.0'));
        expect((await cards.get('gamma')).version).toBe('2.0.0');

        await server.deleteAgent('beta');
        expect(await cards.get('beta')).toBeNull();
    });

    test('publishAll replaces the catalog; unregister removes one card', async () => {
        await cards.save({ ...agent('stale'), annotations: { connection: 'srv', enabled: true, deleted: false } });
        const result = await server.publishAll();
        expect(result.registered.sort()).toEqual(['alpha', 'gamma']);
        expect(result.removed).toEqual(['stale']);

        await expect(gateway.unregister('gamma')).resolves.toEqual({ name: 'gamma', removed: true });
        expect(await cards.get('gamma')).toBeNull();
    });
});
