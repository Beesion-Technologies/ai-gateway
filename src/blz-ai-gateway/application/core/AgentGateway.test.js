// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentGateway = require('./AgentGateway');

function fakeConnectionService(overrides = {}) {
    return {
        addTransport: jest.fn(),
        removeTransport: jest.fn(),
        listTransportNames: jest.fn(),
        addConnection: jest.fn(),
        addConnections: jest.fn(),
        updateConnection: jest.fn(),
        removeConnection: jest.fn(),
        getConnection: jest.fn(),
        searchConnections: jest.fn(),
        listConnectionNames: jest.fn(),
        hasConnection: jest.fn(),
        getClient: jest.fn(),
        setPersistConnections: jest.fn(),
        ...overrides
    };
}

function fakeAgentRepository(overrides = {}) {
    return {
        save: jest.fn(),
        get: jest.fn(),
        list: jest.fn(),
        search: jest.fn(),
        searchSkills: jest.fn(),
        ...overrides
    };
}

describe('AgentGateway', () => {
    describe('transport/connection delegation', () => {
        test('addTransport/removeTransport delegate and are chainable', () => {
            const connectionService = fakeConnectionService();
            const gateway = new AgentGateway(connectionService, fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            expect(gateway.addTransport('http', () => {})).toBe(gateway);
            expect(gateway.removeTransport('http')).toBe(gateway);
            expect(connectionService.addTransport).toHaveBeenCalledWith('http', expect.any(Function));
            expect(connectionService.removeTransport).toHaveBeenCalledWith('http');
        });

        test('listTransportNames delegates to ConnectionService', () => {
            const connectionService = fakeConnectionService({ listTransportNames: jest.fn(() => ['http', 'stdio']) });
            const gateway = new AgentGateway(connectionService, fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            expect(gateway.listTransportNames()).toEqual(['http', 'stdio']);
            expect(connectionService.listTransportNames).toHaveBeenCalledWith({});
        });

        test('addConnection/updateConnection/removeConnection delegate to ConnectionService', async () => {
            const connectionService = fakeConnectionService();
            const gateway = new AgentGateway(connectionService, fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'agentServer1' });
            await gateway.updateConnection({ name: 'agentServer1', url: 'http://x' });
            await gateway.removeConnection('agentServer1');

            expect(connectionService.addConnection).toHaveBeenCalledWith({ name: 'agentServer1' });
            expect(connectionService.updateConnection).toHaveBeenCalledWith({ name: 'agentServer1', url: 'http://x' });
            expect(connectionService.removeConnection).toHaveBeenCalledWith('agentServer1');
        });

        test('addConnections delegates the whole batch in one call', async () => {
            const connectionService = fakeConnectionService();
            const gateway = new AgentGateway(connectionService, fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            const batch = [{ name: 'a' }, { name: 'b' }];

            await gateway.addConnections(batch);

            expect(connectionService.addConnections).toHaveBeenCalledWith(batch);
        });

        test('client() resolves via ConnectionService.getClient', async () => {
            const client = { id: 'c1' };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const gateway = new AgentGateway(connectionService, fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await expect(gateway.client('agentServer1', { origin: {} })).resolves.toBe(client);
            expect(connectionService.getClient).toHaveBeenCalledWith('agentServer1', { origin: {} });
        });
    });

    describe('register', () => {
        test('persists the original card untouched when no overrides are given', async () => {
            const originalCard = { name: 'debtorAgent', description: 'Finds debtors', skills: [{ id: 's1', name: 'search', description: 'find' }] };
            const snapshot = JSON.parse(JSON.stringify(originalCard));
            const client = { getCard: jest.fn(async () => originalCard) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository();
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.register('conn1', { name: 'debtorAgent' });

            const [saved] = agentRepository.save.mock.calls[0];
            expect(saved.description).toBe('Finds debtors');
            expect(saved.skills).toEqual(snapshot.skills);
            expect(saved.registeredAt).toBeUndefined(); // only stamped when overrides are applied
            expect(saved.metadata).toEqual({
                connection: 'conn1',
                pipeline: {},
                overrides: null,
                originalCard: snapshot,
                syncedAt: expect.any(Date)
            });
        });

        test('with no overrides, the card object returned by client.getCard() is left untouched — the saved card is a separate copy', async () => {
            const originalCard = { name: 'debtorAgent', description: 'x', skills: [] };
            const client = { getCard: jest.fn(async () => originalCard) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository();
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.register('conn1', { name: 'debtorAgent' });

            const [saved] = agentRepository.save.mock.calls[0];
            expect(saved).not.toBe(originalCard);
            expect(originalCard).toEqual({ name: 'debtorAgent', description: 'x', skills: [] });
            expect(saved.metadata).toEqual({ connection: 'conn1', pipeline: {}, overrides: null, originalCard: { name: 'debtorAgent', description: 'x', skills: [] }, syncedAt: expect.any(Date) });
        });

        test('applies a description override and per-skill overrides, leaving unmatched skills untouched', async () => {
            const originalCard = {
                name: 'debtorAgent',
                description: 'Finds debtors',
                skills: [
                    { id: 's1', name: 'search', description: 'find' },
                    { id: 's2', name: 'waive', description: 'waive balance' }
                ]
            };
            const client = { getCard: jest.fn(async () => originalCard) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository();
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.register('conn1', {
                name: 'debtorAgent',
                overrides: { description: 'Business-facing search', skills: [{ id: 's1', name: 'Search Debtor', description: 'Search for a debtor' }] },
                pipeline: { input: ['sanitizer'] }
            });

            const [saved] = agentRepository.save.mock.calls[0];
            expect(saved.description).toBe('Business-facing search');
            expect(saved.skills).toEqual([
                { id: 's1', name: 'Search Debtor', description: 'Search for a debtor' },
                { id: 's2', name: 'waive', description: 'waive balance' }
            ]);
            expect(saved.registeredAt).toBeInstanceOf(Date);
            expect(saved.healthy).toBe(true);
            expect(saved.metadata.pipeline).toEqual({ input: ['sanitizer'] });
        });

        test('stores a deep clone of the original card, not a shared reference', async () => {
            const originalCard = { name: 'debtorAgent', description: 'x', skills: [] };
            const client = { getCard: jest.fn(async () => originalCard) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository();
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.register('conn1', { name: 'debtorAgent', overrides: { description: 'y' } });

            const [saved] = agentRepository.save.mock.calls[0];
            expect(saved.metadata.originalCard).toEqual(originalCard);
            expect(saved.metadata.originalCard).not.toBe(originalCard);
        });

        // Bug fix: register() never set card.annotations, so
        // MongoDbDocumentRepository/MemoryDocumentRepository's list()/search()
        // — which require annotations.enabled to return anything at all —
        // always returned zero rows for a real Mongo/Memory-backed
        // AgentRepository. Mirrors McpGateway._register()'s convention.
        test('stamps annotations.{connection, enabled, deleted} so list()/search() actually work', async () => {
            const originalCard = { name: 'debtorAgent', description: 'x', skills: [] };
            const client = { getCard: jest.fn(async () => originalCard) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository();
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.register('conn1', { name: 'debtorAgent' });

            const [saved] = agentRepository.save.mock.calls[0];
            expect(saved.annotations).toEqual({ connection: 'conn1', enabled: true, deleted: false });
        });

        describe('domain (see TenantDomainResolver)', () => {
            test('stamps annotations.domain and every skill.domain from the connection config', async () => {
                const originalCard = {
                    name: 'debtorAgent',
                    description: 'x',
                    skills: [{ id: 's1', name: 'search', description: 'find' }]
                };
                const client = { getCard: jest.fn(async () => originalCard) };
                const connectionService = fakeConnectionService({
                    getClient: jest.fn(async () => client),
                    getConnection: jest.fn(async () => ({ name: 'conn1', domain: 'finance' }))
                });
                const agentRepository = fakeAgentRepository();
                const gateway = new AgentGateway(connectionService, agentRepository);
                gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

                await gateway.register('conn1', { name: 'debtorAgent' });

                const [saved] = agentRepository.save.mock.calls[0];
                expect(saved.annotations.domain).toBe('finance');
                expect(saved.skills).toEqual([{ id: 's1', name: 'search', description: 'find', domain: 'finance' }]);
            });

            test('a per-skill override domain takes precedence over the connection domain', async () => {
                const originalCard = {
                    name: 'debtorAgent',
                    description: 'x',
                    skills: [
                        { id: 's1', name: 'search', description: 'find' },
                        { id: 's2', name: 'waive', description: 'waive balance' }
                    ]
                };
                const client = { getCard: jest.fn(async () => originalCard) };
                const connectionService = fakeConnectionService({
                    getClient: jest.fn(async () => client),
                    getConnection: jest.fn(async () => ({ name: 'conn1', domain: 'finance' }))
                });
                const agentRepository = fakeAgentRepository();
                const gateway = new AgentGateway(connectionService, agentRepository);
                gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

                await gateway.register('conn1', {
                    name: 'debtorAgent',
                    overrides: { skills: [{ id: 's1', domain: 'hr' }] }
                });

                const [saved] = agentRepository.save.mock.calls[0];
                expect(saved.skills).toEqual([
                    { id: 's1', name: 'search', description: 'find', domain: 'hr' },
                    { id: 's2', name: 'waive', description: 'waive balance', domain: 'finance' }
                ]);
            });

            test('no connection domain and no skill override -> skills carry no domain field at all', async () => {
                const originalCard = { name: 'debtorAgent', description: 'x', skills: [{ id: 's1', name: 'search', description: 'find' }] };
                const client = { getCard: jest.fn(async () => originalCard) };
                const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
                const agentRepository = fakeAgentRepository();
                const gateway = new AgentGateway(connectionService, agentRepository);
                gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

                await gateway.register('conn1', { name: 'debtorAgent' });

                const [saved] = agentRepository.save.mock.calls[0];
                expect(saved.annotations.domain).toBeUndefined();
                expect(saved.skills).toEqual([{ id: 's1', name: 'search', description: 'find' }]);
            });
        });
    });

    describe('getCard', () => {
        test('throws when the agent is not registered', async () => {
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository({ get: jest.fn(async () => null) }));
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.getCard('ghost')).rejects.toThrow('Agent "ghost" not registered');
        });

        test('returns the stored card', async () => {
            const card = { name: 'debtorAgent' };
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository({ get: jest.fn(async () => card) }));
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.getCard('debtorAgent')).resolves.toBe(card);
        });
    });

    describe('listCards', () => {
        test('throws when connectionName is empty or blank', async () => {
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository());
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.listCards('')).rejects.toThrow('Connection name is required in listCards');
            await expect(gateway.listCards('   ')).rejects.toThrow('Connection name is required in listCards');
        });

        test('scopes the repository query by connection', async () => {
            const agentRepository = fakeAgentRepository({ list: jest.fn(async () => ({ cards: [], nextCursor: null })) });
            const gateway = new AgentGateway(fakeConnectionService(), agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.listCards('conn1', { cursor: 'abc' });

            expect(agentRepository.list).toHaveBeenCalledWith({ cursor: 'abc', connection: 'conn1' }, {});
        });
    });

    describe('welcome', () => {
        test('throws when the agent is not registered', async () => {
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository({ get: jest.fn(async () => null) }));
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.welcome('ghost', 'search')).rejects.toThrow('Agent "ghost" not registered');
        });

        test('throws when the card has no connection info', async () => {
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository({ get: jest.fn(async () => ({ name: 'a', metadata: {} })) }));
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.welcome('a', 'search')).rejects.toThrow('Agent "a" has no connection info');
        });

        test('delegates to the resolved client', async () => {
            const client = { welcome: jest.fn(async () => 'Hi there') };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository({ get: jest.fn(async () => ({ name: 'a', metadata: { connection: 'conn1' } })) });
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await expect(gateway.welcome('a', 'search', { x: 1 })).resolves.toBe('Hi there');
            expect(client.welcome).toHaveBeenCalledWith('a', 'search', { x: 1 });
        });
    });

    describe('task lifecycle — resolved through _getClientByAgent', () => {
        function setupRegisteredAgent(clientOverrides = {}) {
            const client = { sendTask: jest.fn(), getTask: jest.fn(), cancelTask: jest.fn(), deleteTask: jest.fn(), replyTask: jest.fn(), failTask: jest.fn(), ...clientOverrides };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const agentRepository = fakeAgentRepository({ get: jest.fn(async () => ({ name: 'a', metadata: { connection: 'conn1' } })) });
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            return { gateway, client, connectionService };
        }

        test('sendTask resolves the client via the card and delegates the payload', async () => {
            const payload = { message: { parts: [] } };
            const { gateway, client } = setupRegisteredAgent({ sendTask: jest.fn(async () => ({ id: 't1', state: 'submitted' })) });
            await expect(gateway.sendTask('a', payload)).resolves.toEqual({ id: 't1', state: 'submitted' });
            expect(client.sendTask).toHaveBeenCalledWith(payload);
        });

        test('getTask/cancelTask/deleteTask/replyTask/failTask all delegate to the resolved client', async () => {
            const { gateway, client } = setupRegisteredAgent();
            await gateway.getTask('a', 't1');
            await gateway.cancelTask('a', 't1');
            await gateway.deleteTask('a', 't1');
            await gateway.replyTask('a', 't1', { message: {} });
            await gateway.failTask('a', 't1', 'boom');

            expect(client.getTask).toHaveBeenCalledWith('t1');
            expect(client.cancelTask).toHaveBeenCalledWith('t1');
            expect(client.deleteTask).toHaveBeenCalledWith('t1');
            expect(client.replyTask).toHaveBeenCalledWith('t1', { message: {} });
            expect(client.failTask).toHaveBeenCalledWith('t1', 'boom');
        });

        test('throws when the agent is not registered, before ever resolving a client', async () => {
            const connectionService = fakeConnectionService();
            const agentRepository = fakeAgentRepository({ get: jest.fn(async () => null) });
            const gateway = new AgentGateway(connectionService, agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await expect(gateway.sendTask('ghost', {})).rejects.toThrow('Agent "ghost" not registered');
            expect(connectionService.getClient).not.toHaveBeenCalled();
        });

        test('throws when the registered card has no connection info', async () => {
            const agentRepository = fakeAgentRepository({ get: jest.fn(async () => ({ name: 'a', metadata: {} })) });
            const gateway = new AgentGateway(fakeConnectionService(), agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.getTask('a', 't1')).rejects.toThrow('Agent "a" has no connection info');
        });
    });

    describe('admin search', () => {
        test('searchCards and searchSkills delegate straight to the repository', async () => {
            const agentRepository = fakeAgentRepository({
                search: jest.fn(async () => ({ cards: [], total: 0 })),
                searchSkills: jest.fn(async () => ({ skills: [], total: 0 }))
            });
            const gateway = new AgentGateway(fakeConnectionService(), agentRepository);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.searchCards({ name: 'debtor' });
            await gateway.searchSkills({ id: 'search' });

            expect(agentRepository.search).toHaveBeenCalledWith({ name: 'debtor' }, {});
            expect(agentRepository.searchSkills).toHaveBeenCalledWith({ id: 'search' }, {});
        });
    });

    describe('authenticate', () => {
        test('is open access when no AuthenticationService is configured', async () => {
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository(), null);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.authenticate({})).resolves.toEqual({ valid: true });
        });

        test('delegates to the configured AuthenticationService', async () => {
            const authenticationService = { authenticate: jest.fn(async () => ({ valid: true, principal: { sub: 'jdoe' } })) };
            const gateway = new AgentGateway(fakeConnectionService(), fakeAgentRepository(), authenticationService);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            const result = await gateway.authenticate({ authorization: 'Bearer x' });

            expect(authenticationService.authenticate).toHaveBeenCalledWith({ authorization: 'Bearer x' });
            expect(result).toEqual({ valid: true, principal: { sub: 'jdoe' } });
        });
    });
});
