// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentGateway = require('./AgentGateway');
const MemoryDocumentRepository = require('../../infraestructure/output/repository/document/MemoryDocumentRepository.js');

// The agent registry: refresh from a connection's catalog, publication from an
// agent server, unregister — and what register() keeps for them (overrides).

const card = (name, extra = {}) => ({ name, description: `${name} agent`, version: '1.0.0', skills: [{ id: `${name}-skill`, name: 'Skill', description: 'does it' }], ...extra });

function setup({ serverCards = [], connections = { srv: { name: 'srv', domain: 'blazedpath' }, other: { name: 'other' } }, client: clientOverrides = {} } = {}) {
    const catalog = new Map(serverCards.map(c => [c.name, c]));
    const client = {
        getCard: jest.fn(async (name) => {
            if (!catalog.has(name)) throw Object.assign(new Error(`Config not found for agent "${name}"`), { status: 404 });
            return catalog.get(name);
        }),
        listCards: jest.fn(async ({ limit = 100, offset = 0 } = {}) => {
            const all = [...catalog.values()];
            return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
        }),
        ...clientOverrides,
    };
    const connectionService = {
        getConnection: jest.fn(async (name) => connections[name] ?? null),
        getClient: jest.fn(async () => client),
    };
    const repo = new MemoryDocumentRepository();
    const gateway = new AgentGateway(connectionService, repo);
    gateway.setAccessPolicy(false);
    return { gateway, repo, client, catalog };
}

const asServer = (name) => ({ origin: { username: name, roles: [] } });

describe('AgentGateway registry', () => {
    describe('refreshConnection', () => {
        test('registers every agent the server hosts, with the connection domain and annotations', async () => {
            const { gateway, repo } = setup({ serverCards: [card('a'), card('b')] });

            const result = await gateway.refreshConnection('srv');

            expect(result).toEqual({ connection: 'srv', registered: ['a', 'b'], removed: [], failed: [] });
            const stored = await repo.get('a');
            expect(stored.annotations).toEqual({ connection: 'srv', enabled: true, deleted: false, domain: 'blazedpath' });
            expect(stored.skills[0].domain).toBe('blazedpath');
            expect(stored.metadata.connection).toBe('srv');
        });

        test('reads the whole catalog page by page', async () => {
            const many = Array.from({ length: 450 }, (_, i) => card(`agent${String(i).padStart(3, '0')}`));
            const { gateway, client } = setup({ serverCards: many });

            const result = await gateway.refreshConnection('srv');

            expect(result.registered).toHaveLength(450);
            expect(client.listCards).toHaveBeenCalledTimes(3);
        });

        test('removes the cards of agents the server no longer hosts, only for that connection', async () => {
            const { gateway, repo, catalog } = setup({ serverCards: [card('a'), card('b')] });
            await gateway.refreshConnection('srv');
            await repo.save({ ...card('x'), annotations: { connection: 'other', enabled: true, deleted: false } });
            catalog.delete('b');

            const result = await gateway.refreshConnection('srv');

            expect(result.removed).toEqual(['b']);
            expect(await repo.get('b')).toBeNull();
            expect(await repo.get('x')).not.toBeNull();
        });

        test('keeps the overrides and pipeline set at registration', async () => {
            const { gateway, repo, catalog } = setup({ serverCards: [card('a')] });
            await gateway.register('srv', { name: 'a', overrides: { description: 'Curated description' }, pipeline: { input: ['sanitizer'] } });
            catalog.set('a', card('a', { version: '2.0.0', description: 'new server description' }));

            await gateway.refreshConnection('srv');

            const stored = await repo.get('a');
            expect(stored.version).toBe('2.0.0');
            expect(stored.description).toBe('Curated description');
            expect(stored.metadata.pipeline).toEqual({ input: ['sanitizer'] });
            expect(stored.metadata.overrides).toEqual({ description: 'Curated description' });
        });

        test('never takes over an agent registered from another connection', async () => {
            const { gateway, repo } = setup({ serverCards: [card('a')] });
            await repo.save({ ...card('a'), annotations: { connection: 'other', enabled: true, deleted: false } });

            const result = await gateway.refreshConnection('srv');

            expect(result.registered).toEqual([]);
            expect(result.failed).toEqual([{ name: 'a', error: 'already registered from connection "other"' }]);
            expect((await repo.get('a')).annotations.connection).toBe('other');
        });

        test('reads the cards of the connection in one query: a second refresh does no per-agent get', async () => {
            const { gateway, repo } = setup({ serverCards: [card('a'), card('b'), card('c')] });
            await gateway.refreshConnection('srv');
            const get = jest.spyOn(repo, 'get');

            await gateway.refreshConnection('srv');

            expect(get).not.toHaveBeenCalled();
        });

        test('writes every card in one bulk saveMany and removes in one removeMany', async () => {
            const { gateway, repo, catalog } = setup({ serverCards: Array.from({ length: 30 }, (_, i) => card(`agent${String(i).padStart(2, '0')}`)) });
            const saveMany = jest.spyOn(repo, 'saveMany');
            const save = jest.spyOn(repo, 'save');

            const result = await gateway.refreshConnection('srv');

            expect(result.registered).toHaveLength(30);
            expect(result.registered).toEqual([...result.registered].sort());
            expect(saveMany).toHaveBeenCalledTimes(1);
            expect(saveMany.mock.calls[0][0]).toHaveLength(30);
            expect(save.mock.calls.length).toBe(30); // only MemoryDocumentRepository.saveMany's own loop

            catalog.delete('agent00'); catalog.delete('agent01');
            const removeMany = jest.spyOn(repo, 'removeMany');
            const second = await gateway.refreshConnection('srv');
            expect(removeMany).toHaveBeenCalledWith(expect.arrayContaining(['agent00', 'agent01']));
            expect(second.removed).toEqual(['agent00', 'agent01']);
        });

        test('without saveMany/removeMany, writes at most 8 at a time', async () => {
            const { gateway, repo } = setup({ serverCards: Array.from({ length: 30 }, (_, i) => card(`agent${String(i).padStart(2, '0')}`)) });
            repo.saveMany = undefined;
            let inFlight = 0, peak = 0;
            const save = repo.save.bind(repo);
            repo.save = async (doc) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 5)); inFlight--; return save(doc); };

            const result = await gateway.refreshConnection('srv');

            expect(result.registered).toHaveLength(30);
            expect(peak).toBeGreaterThan(1);
            expect(peak).toBeLessThanOrEqual(8);
        });

        test('a failed bulk write reports every card as failed', async () => {
            const { gateway, repo } = setup({ serverCards: [card('a'), card('b')] });
            repo.saveMany = async () => { throw new Error('store down'); };

            const result = await gateway.refreshConnection('srv');

            expect(result.registered).toEqual([]);
            expect(result.failed).toEqual([{ name: 'a', error: 'store down' }, { name: 'b', error: 'store down' }]);
        });

        test('404 for an unknown connection', async () => {
            const { gateway } = setup();
            await expect(gateway.refreshConnection('nope')).rejects.toMatchObject({ httpStatus: 404, code: 'A2A_CONNECTION_NOT_FOUND' });
        });

        test('501 when the agent server has no catalog (older than listCards)', async () => {
            const http = setup({ client: { listCards: jest.fn(async () => { throw Object.assign(new Error('HTTP 404'), { status: 404 }); }) } });
            await expect(http.gateway.refreshConnection('srv')).rejects.toMatchObject({ httpStatus: 501, code: 'A2A_CATALOG_UNSUPPORTED' });

            const rpc = setup({ client: { listCards: jest.fn(async () => { throw new Error('Unknown A2A method: "agents.listCards"'); }) } });
            await expect(rpc.gateway.refreshConnection('srv')).rejects.toMatchObject({ httpStatus: 501 });

            const none = setup({ client: { listCards: undefined } });
            await expect(none.gateway.refreshConnection('srv')).rejects.toMatchObject({ httpStatus: 501 });
        });
    });

    describe('publishAgents', () => {
        test('only the agent server of the connection may publish (403 otherwise)', async () => {
            const { gateway } = setup({ serverCards: [card('a')] });
            await expect(gateway.publishAgents('srv', { agents: ['a'] }, asServer('someone-else'))).rejects.toMatchObject({ httpStatus: 403, code: 'A2A_PUBLISH_FORBIDDEN' });
            await expect(gateway.publishAgents('srv', { agents: ['a'] }, {})).rejects.toMatchObject({ httpStatus: 403 });
        });

        test('fetches each published card from the connection, never from the caller', async () => {
            const { gateway, repo, client } = setup({ serverCards: [card('a')] });

            const result = await gateway.publishAgents('srv', { agents: ['a', { name: 'forged' }, ''] }, asServer('srv'));

            expect(client.getCard).toHaveBeenCalledWith('a');
            expect(client.getCard).toHaveBeenCalledTimes(1);
            expect(result.registered).toEqual(['a']);
            expect((await repo.get('a')).description).toBe('a agent');
        });

        test('removed agents lose their card; replace drops the rest of the connection', async () => {
            const { gateway, repo, catalog } = setup({ serverCards: [card('a'), card('b'), card('c')] });
            await gateway.refreshConnection('srv');
            catalog.delete('b');

            const r1 = await gateway.publishAgents('srv', { removed: ['b'] }, asServer('srv'));
            expect(r1.removed).toEqual(['b']);

            const r2 = await gateway.publishAgents('srv', { agents: ['a'], replace: true }, asServer('srv'));
            expect(r2).toMatchObject({ registered: ['a'], removed: ['c'], failed: [] });
            expect(await repo.get('c')).toBeNull();
        });

        test('an agent whose card cannot be read is reported and, with replace, not removed', async () => {
            const { gateway, repo, catalog } = setup({ serverCards: [card('a'), card('b')] });
            await gateway.refreshConnection('srv');
            catalog.delete('b');

            const result = await gateway.publishAgents('srv', { agents: ['a', 'b'], replace: true }, asServer('srv'));

            expect(result.registered).toEqual(['a']);
            expect(result.removed).toEqual([]);
            expect(result.failed).toEqual([expect.objectContaining({ name: 'b' })]);
            expect(await repo.get('b')).not.toBeNull();
        });

        test('404 for an unknown connection', async () => {
            const { gateway } = setup();
            await expect(gateway.publishAgents('nope', { agents: [] }, asServer('nope'))).rejects.toMatchObject({ httpStatus: 404 });
        });
    });

    describe('unregister', () => {
        test('removes the card and reports whether there was one', async () => {
            const { gateway, repo } = setup({ serverCards: [card('a')] });
            await gateway.register('srv', { name: 'a' });

            await expect(gateway.unregister('a')).resolves.toEqual({ name: 'a', removed: true });
            expect(await repo.get('a')).toBeNull();
            await expect(gateway.unregister('a')).resolves.toEqual({ name: 'a', removed: false });
        });
    });
});
