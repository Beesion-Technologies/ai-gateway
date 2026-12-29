// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentServer = require('./AgentServer');
const GatewayRegistryPublisher = require('../infraestructure/output/registry/GatewayRegistryPublisher.js');

// Catalog (listCards) and publication to the agent registry.

function repoWith(configs) {
    const store = new Map(configs.map(c => [c.name, c]));
    return {
        get: jest.fn(async (n) => store.get(n) ?? null),
        save: jest.fn(async (c) => { store.set(c.name, c); }),
        delete: jest.fn(async (n) => { store.delete(n); }),
        search: jest.fn(async ({ limit = 20, offset = 0 } = {}) => {
            const all = [...store.values()].sort((a, b) => a.name.localeCompare(b.name));
            return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
        }),
    };
}

const config = (name) => ({ name, description: `${name} agent`, skills: [{ id: 's1', tools: ['t1'] }] });
const server = (repo, registry = null) => new AgentServer({ agentRepository: repo, executionService: {}, agentExecution: {}, registry });

describe('AgentServer registry', () => {
    test('listCards returns A2A cards a page at a time, like getCard', async () => {
        const s = server(repoWith([config('b'), config('a'), config('c')]));

        const page = await s.listCards({ limit: 2, offset: 0 });

        expect(page).toMatchObject({ total: 3, limit: 2, offset: 0 });
        expect(page.items.map(c => c.name)).toEqual(['a', 'b']);
        expect(page.items[0]).toEqual(await s.getCard('a'));
        expect(page.items[0].skills[0]).toMatchObject({ id: 's1', name: 's1' });
    });

    test('listCards clamps limit and offset', async () => {
        const repo = repoWith([config('a')]);
        await server(repo).listCards({ limit: 100000, offset: -5 });
        expect(repo.search).toHaveBeenCalledWith({ limit: 500, offset: 0 });
    });

    test('saveAgent/deleteAgent publish the change', async () => {
        const registry = { publish: jest.fn(async () => ({})) };
        const s = server(repoWith([]), registry);

        await s.saveAgent(config('a'));
        await s.deleteAgent('a');

        expect(registry.publish).toHaveBeenNthCalledWith(1, { agents: ['a'] });
        expect(registry.publish).toHaveBeenNthCalledWith(2, { removed: ['a'] });
    });

    test('a registry failure does not fail the agent change', async () => {
        const registry = { publish: jest.fn(async () => { throw new Error('gateway down'); }) };
        const repo = repoWith([]);

        await expect(server(repo, registry).saveAgent(config('a'))).resolves.toBeUndefined();
        expect(repo.save).toHaveBeenCalled();
    });

    test('publishAll publishes the complete catalog with replace', async () => {
        const registry = { publish: jest.fn(async (u) => ({ registered: u.agents, removed: [], failed: [] })) };
        const s = server(repoWith([config('b'), config('a')]), registry);

        await s.publishAll();

        expect(registry.publish).toHaveBeenCalledWith({ agents: ['a', 'b'], replace: true });
        expect(await server(repoWith([])).publishAll()).toBeNull();
    });
});

describe('GatewayRegistryPublisher', () => {
    test('publishes names for its connection through the gateway client', async () => {
        const client = { a2aPublishAgents: jest.fn(async () => ({ registered: ['a'] })) };
        const p = new GatewayRegistryPublisher({ client, connectionName: 'blz-agent-server' });

        await p.publish({ agents: ['a'] });

        expect(client.a2aPublishAgents).toHaveBeenCalledWith('blz-agent-server', { agents: ['a'] });
    });

    test('publishAtStartup retries while the gateway is not reachable', async () => {
        const p = new GatewayRegistryPublisher({ client: {}, connectionName: 'srv', startupDelaysMs: [1, 1] });
        const publishAll = jest.fn()
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockResolvedValueOnce({ registered: ['a'], removed: [], failed: [] });

        await expect(p.publishAtStartup(publishAll)).resolves.toEqual({ registered: ['a'], removed: [], failed: [] });
        expect(publishAll).toHaveBeenCalledTimes(2);
    });

    test('publishAtStartup gives up at once on 403 and after the last delay otherwise', async () => {
        const forbidden = jest.fn().mockRejectedValue(Object.assign(new Error('no'), { httpStatus: 403 }));
        await expect(new GatewayRegistryPublisher({ client: {}, connectionName: 'srv', startupDelaysMs: [1, 1] }).publishAtStartup(forbidden)).resolves.toBeNull();
        expect(forbidden).toHaveBeenCalledTimes(1);

        const down = jest.fn().mockRejectedValue(new Error('down'));
        await expect(new GatewayRegistryPublisher({ client: {}, connectionName: 'srv', startupDelaysMs: [1, 1] }).publishAtStartup(down)).resolves.toBeNull();
        expect(down).toHaveBeenCalledTimes(3);
    });
});
