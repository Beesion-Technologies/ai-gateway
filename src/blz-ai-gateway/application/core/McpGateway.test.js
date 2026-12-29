// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const McpGateway = require('./McpGateway');

function fakeConnectionService(overrides = {}) {
    return {
        addConnection: jest.fn(),
        updateConnection: jest.fn(),
        removeConnection: jest.fn(),
        getConnection: jest.fn(),
        getClient: jest.fn(),
        listConnectionNames: jest.fn(),
        hasConnection: jest.fn(),
        searchConnections: jest.fn(),
        addTransport: jest.fn(),
        removeTransport: jest.fn(),
        listTransportNames: jest.fn(),
        setPersistConnections: jest.fn(),
        ...overrides
    };
}

function fakeMcpRepository(overrides = {}) {
    return {
        listTools: jest.fn(),
        getTool: jest.fn(),
        searchTools: jest.fn(async () => ({ items: [] })),
        saveTools: jest.fn(),
        saveTool: jest.fn(),
        deleteToolsByConnection: jest.fn(),
        deleteResourcesByConnection: jest.fn(),
        deletePromptsByConnection: jest.fn(),
        listResources: jest.fn(),
        getResource: jest.fn(),
        searchResources: jest.fn(async () => ({ items: [] })),
        saveResources: jest.fn(),
        saveResource: jest.fn(),
        listPrompts: jest.fn(),
        getPrompt: jest.fn(),
        searchPrompts: jest.fn(async () => ({ items: [] })),
        savePrompts: jest.fn(),
        savePrompt: jest.fn(),
        ...overrides
    };
}

describe('McpGateway', () => {
    let warnSpy;
    beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => { warnSpy.mockRestore(); });

    describe('_register (exercised via addConnection) — tools', () => {
        test('prefixes tool names, tags the connection annotation, and strips $ keys', async () => {
            const client = {
                listTools: jest.fn(async () => ({
                    tools: [{ name: 'getInvoice', description: 'x', $schema: 'ignored', inputSchema: { $id: 'y', type: 'object' } }],
                    nextCursor: null
                }))
            };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', transport: 'http', implements: ['tools'], prefix: 'billing__' });

            expect(connectionService.addConnection).toHaveBeenCalledWith({ name: 'billing', transport: 'http', implements: ['tools'], prefix: 'billing__' });
            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            expect(savedTools).toHaveLength(1);
            expect(savedTools[0]).toMatchObject({
                name: 'billing__getInvoice',
                annotations: { connection: 'billing', enabled: true }
            });
            // No prior record for this tool — deleted is never set at all, not defaulted to false.
            expect(savedTools[0].annotations.deleted).toBeUndefined();
            expect(savedTools[0]).not.toHaveProperty('$schema');
            expect(savedTools[0].inputSchema).not.toHaveProperty('$id');
        });

        test('stamps annotations.domain when the connection config declares one (see TenantDomainResolver)', async () => {
            const client = { listTools: jest.fn(async () => ({ tools: [{ name: 'getInvoice' }], nextCursor: null })) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['tools'], domain: 'finance' });

            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            expect(savedTools[0].annotations.domain).toBe('finance');
        });

        test('no annotations.domain at all when the connection config has none', async () => {
            const client = { listTools: jest.fn(async () => ({ tools: [{ name: 'getInvoice' }], nextCursor: null })) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['tools'] });

            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            expect(savedTools[0].annotations.domain).toBeUndefined();
        });

        test('paginates through all cursor pages before persisting', async () => {
            const client = {
                listTools: jest.fn()
                    .mockResolvedValueOnce({ tools: [{ name: 'a' }], nextCursor: 'page2' })
                    .mockResolvedValueOnce({ tools: [{ name: 'b' }], nextCursor: null })
            };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['tools'] });

            expect(client.listTools).toHaveBeenCalledTimes(2);
            expect(client.listTools).toHaveBeenNthCalledWith(2, { cursor: 'page2' });
            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            expect(savedTools.map(t => t.name).sort()).toEqual(['a', 'b']);
        });

        test('preserves an existing deleted=true flag for a tool that is still present', async () => {
            const client = { listTools: jest.fn(async () => ({ tools: [{ name: 'getInvoice' }], nextCursor: null })) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository({
                searchTools: jest.fn(async () => ({ items: [{ name: 'getInvoice', annotations: { connection: 'billing', deleted: true } }] }))
            });
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['tools'] });

            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            expect(savedTools[0].annotations.deleted).toBe(true);
        });

        test('soft-deletes tools that disappeared from the remote server, never dropping them from the repository', async () => {
            const client = { listTools: jest.fn(async () => ({ tools: [{ name: 'stillThere' }], nextCursor: null })) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository({
                searchTools: jest.fn(async () => ({
                    items: [
                        { name: 'stillThere', annotations: { connection: 'billing', deleted: false } },
                        { name: 'goneNow', annotations: { connection: 'billing', deleted: false } }
                    ]
                }))
            });
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['tools'] });

            const [savedTools] = mcpRepository.saveTools.mock.calls[0];
            const gone = savedTools.find(t => t.name === 'goneNow');
            expect(gone.annotations.deleted).toBe(true);
            const present = savedTools.find(t => t.name === 'stillThere');
            expect(present.annotations.deleted).toBe(false);
        });

        test('skips registration entirely when the client cannot be resolved (does not throw)', async () => {
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => { throw new Error('No transport'); }) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await expect(gateway.addConnection({ name: 'billing', implements: ['tools'] })).resolves
                .toEqual({ connection: 'billing', registered: {}, failed: [{ capability: 'connect', message: 'No transport' }] });
            expect(mcpRepository.saveTools).not.toHaveBeenCalled();
        });

        test('swallows a listTools failure without throwing (logs and moves on)', async () => {
            const client = { listTools: jest.fn(async () => { throw new Error('boom'); }) };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await expect(gateway.addConnection({ name: 'billing', implements: ['tools'] })).resolves
                .toEqual({ connection: 'billing', registered: {}, failed: [{ capability: 'tools', message: 'boom' }] });
            expect(mcpRepository.saveTools).not.toHaveBeenCalled();
        });

        test('does not touch tools when "tools" is not in connection.implements', async () => {
            const client = { listTools: jest.fn() };
            const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.addConnection({ name: 'billing', implements: ['resources'] });

            expect(client.listTools).not.toHaveBeenCalled();
            expect(mcpRepository.saveTools).not.toHaveBeenCalled();
        });

        describe('with listToolsByConnection (whole connection in one query)', () => {
            const names = Array.from({ length: 30 }, (_, i) => `tool${String(i).padStart(2, '0')}`);
            const stored = (name, annotations = {}) => ({ name, annotations: { connection: 'billing', schemaHash: 'old', ...annotations } });

            function setup({ remote, storedTools }) {
                const client = { listTools: jest.fn(async () => ({ tools: remote.map(name => ({ name })), nextCursor: null })) };
                const connectionService = fakeConnectionService({ getClient: jest.fn(async () => client) });
                const mcpRepository = fakeMcpRepository({ listToolsByConnection: jest.fn(async () => storedTools) });
                const gateway = new McpGateway(connectionService, mcpRepository, {});
                gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
                return { gateway, mcpRepository };
            }

            test('compares every stored tool without searchTools or per-tool getTool lookups', async () => {
                const { gateway, mcpRepository } = setup({ remote: names, storedTools: names.map(n => stored(n)) });

                await gateway.addConnection({ name: 'billing', implements: ['tools'] });

                expect(mcpRepository.listToolsByConnection).toHaveBeenCalledWith('billing');
                expect(mcpRepository.searchTools).not.toHaveBeenCalled();
                expect(mcpRepository.getTool).not.toHaveBeenCalled();
                const [savedTools] = mcpRepository.saveTools.mock.calls[0];
                expect(savedTools).toHaveLength(30);
                // every tool found its previous version (schema history recorded), not only the first 20
                expect(savedTools.every(t => t.annotations.schemaHistory[0]?.hash === 'old')).toBe(true);
            });

            test('soft-deletes tools gone from the server beyond the first 20', async () => {
                const { gateway, mcpRepository } = setup({ remote: names.slice(0, 5), storedTools: names.map(n => stored(n)) });

                await gateway.addConnection({ name: 'billing', implements: ['tools'] });

                const [savedTools] = mcpRepository.saveTools.mock.calls[0];
                expect(savedTools.filter(t => t.annotations.deleted === true).map(t => t.name)).toEqual(names.slice(5));
            });

            test('already-deleted tools are not re-saved, and their schema still seeds the history', async () => {
                const { gateway, mcpRepository } = setup({
                    remote: ['tool00'],
                    storedTools: [stored('tool00', { deleted: true }), stored('tool01', { deleted: true })],
                });

                await gateway.addConnection({ name: 'billing', implements: ['tools'] });

                const [savedTools] = mcpRepository.saveTools.mock.calls[0];
                expect(savedTools.map(t => t.name)).toEqual(['tool00']);
                expect(savedTools[0].annotations.schemaHistory[0]?.hash).toBe('old');
                expect(mcpRepository.getTool).not.toHaveBeenCalled();
            });

            test('a tool not stored under this connection is still looked up by name', async () => {
                const { gateway, mcpRepository } = setup({ remote: ['newTool'], storedTools: [] });

                await gateway.addConnection({ name: 'billing', implements: ['tools'] });

                expect(mcpRepository.getTool).toHaveBeenCalledWith('newTool');
            });
        });
    });

    describe('callTool', () => {
        function setup({ tool, connection, callResult } = {}) {
            const client = { callTool: jest.fn(async () => callResult ?? { content: [], isError: false }) };
            const connectionService = fakeConnectionService({
                getConnection: jest.fn(async () => connection ?? null),
                getClient: jest.fn(async () => client)
            });
            const mcpRepository = fakeMcpRepository({ getTool: jest.fn(async () => tool ?? null) });
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            return { gateway, client, connectionService, mcpRepository };
        }

        test('throws when the tool is not registered', async () => {
            const { gateway } = setup({ tool: null });
            await expect(gateway.callTool('ghost__tool', {})).rejects.toThrow('Tool "ghost__tool" not found in repository');
        });

        test('throws when the tool has no connection annotation', async () => {
            const { gateway } = setup({ tool: { name: 'x', annotations: {} } });
            await expect(gateway.callTool('x', {})).rejects.toThrow('does not have connection annotation');
        });

        test('throws with a detailed message when args fail schema validation', async () => {
            const tool = {
                name: 'billing__getInvoice',
                annotations: { connection: 'billing' },
                inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
            };
            const { gateway } = setup({ tool, connection: { name: 'billing' } });
            await expect(gateway.callTool('billing__getInvoice', {})).rejects.toThrow(/Invalid arguments for tool "billing__getInvoice"/);
        });

        test('throws when the owning connection no longer exists', async () => {
            const tool = { name: 'billing__getInvoice', annotations: { connection: 'billing' }, inputSchema: {} };
            const { gateway } = setup({ tool, connection: null });
            await expect(gateway.callTool('billing__getInvoice', { id: '1' })).rejects.toThrow('Connection "billing" not found for tool "billing__getInvoice"');
        });

        test('strips the connection prefix before delegating to the client', async () => {
            const tool = { name: 'billing__getInvoice', annotations: { connection: 'billing' }, inputSchema: {} };
            const { gateway, client } = setup({ tool, connection: { name: 'billing', prefix: 'billing__' } });

            await gateway.callTool('billing__getInvoice', { id: '1' });

            expect(client.callTool).toHaveBeenCalledWith('getInvoice', { id: '1' });
        });

        test('passes the tool name through unchanged when the connection has no prefix', async () => {
            const tool = { name: 'getInvoice', annotations: { connection: 'billing' }, inputSchema: {} };
            const { gateway, client } = setup({ tool, connection: { name: 'billing' } });

            await gateway.callTool('getInvoice', { id: '1' });

            expect(client.callTool).toHaveBeenCalledWith('getInvoice', { id: '1' });
        });

        // metadata (in particular .traceparent) is only
        // forwarded to the client for websocket-reverse: every other transport's
        // 3rd positional callTool() param means something else (timeout ms /
        // options), so passing metadata there unconditionally would corrupt it.
        test('forwards metadata as a 3rd arg only for a websocket-reverse connection', async () => {
            const tool = { name: 'local__tool', annotations: { connection: 'local' }, inputSchema: {} };
            const { gateway, client } = setup({ tool, connection: { name: 'local', transport: 'websocket-reverse' } });

            await gateway.callTool('local__tool', { id: '1' }, { traceparent: '00-abc-def-01' });

            expect(client.callTool).toHaveBeenCalledWith('local__tool', { id: '1' }, { traceparent: '00-abc-def-01' });
        });

        // every other transport has no sibling-metadata
        // channel (two wrap the official MCP SDK, which only exposes
        // `arguments`/RequestOptions.timeout), so .traceparent rides inside
        // the call's own arguments under a reserved key instead — the same
        // smuggling technique __auth_* already uses for Auth B credentials.
        // Never as the 3rd positional callTool() param, which means a timeout
        // (ms) or options object depending on the client, not metadata.
        test('forwards traceparent as a reserved __trace_traceparent argument for a plain http connection', async () => {
            const tool = { name: 'billing__getInvoice', annotations: { connection: 'billing' }, inputSchema: {} };
            const { gateway, client } = setup({ tool, connection: { name: 'billing', transport: 'http' } });

            await gateway.callTool('billing__getInvoice', { id: '1' }, { traceparent: '00-abc-def-01' });

            expect(client.callTool).toHaveBeenCalledWith('billing__getInvoice', { id: '1', __trace_traceparent: '00-abc-def-01' });
        });

        test('does not add __trace_traceparent when no traceparent is present', async () => {
            const tool = { name: 'billing__getInvoice', annotations: { connection: 'billing' }, inputSchema: {} };
            const { gateway, client } = setup({ tool, connection: { name: 'billing', transport: 'http' } });

            await gateway.callTool('billing__getInvoice', { id: '1' });

            expect(client.callTool).toHaveBeenCalledWith('billing__getInvoice', { id: '1' });
        });
    });

    describe('removeConnection', () => {
        test('removes the transport connection and all persisted capabilities for it', async () => {
            const connectionService = fakeConnectionService();
            const mcpRepository = fakeMcpRepository();
            const gateway = new McpGateway(connectionService, mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.removeConnection('billing');

            expect(connectionService.removeConnection).toHaveBeenCalledWith('billing');
            expect(mcpRepository.deleteToolsByConnection).toHaveBeenCalledWith('billing');
            expect(mcpRepository.deleteResourcesByConnection).toHaveBeenCalledWith('billing');
            expect(mcpRepository.deletePromptsByConnection).toHaveBeenCalledWith('billing');
        });
    });

    describe('listTools / listResources / listPrompts — connection name guard', () => {
        test.each([
            ['listTools', 'listTools'],
            ['listResources', 'listResources'],
            ['listPrompts', 'listPrompts']
        ])('%s throws when connectionName is empty', async (method) => {
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway[method]('')).rejects.toThrow('Connection name is required');
            await expect(gateway[method]('   ')).rejects.toThrow('Connection name is required');
        });

        test('listTools delegates to the repository, scoped by connection', async () => {
            const mcpRepository = fakeMcpRepository({ listTools: jest.fn(async () => ({ tools: [], nextCursor: null })) });
            const gateway = new McpGateway(fakeConnectionService(), mcpRepository, {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            await gateway.listTools('billing', { cursor: 'abc' });

            expect(mcpRepository.listTools).toHaveBeenCalledWith({ cursor: 'abc', connection: 'billing' });
        });
    });

    describe('removeDollarKeys', () => {
        test('strips top-level $ keys', () => {
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            expect(gateway.removeDollarKeys({ $schema: 'x', name: 'y' })).toEqual({ name: 'y' });
        });

        test('recurses into nested objects and arrays', () => {
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            const input = { inputSchema: { $id: 'x', properties: { a: { $ref: '#/x', type: 'string' } } }, list: [{ $meta: 1, keep: 2 }] };
            expect(gateway.removeDollarKeys(input)).toEqual({
                inputSchema: { properties: { a: { type: 'string' } } },
                list: [{ keep: 2 }]
            });
        });

        test('passes non-object values through unchanged', () => {
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {});
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            expect(gateway.removeDollarKeys('plain')).toBe('plain');
            expect(gateway.removeDollarKeys(42)).toBe(42);
            expect(gateway.removeDollarKeys(null)).toBeNull();
        });
    });

    describe('authenticate', () => {
        test('is open access when no AuthenticationService is configured', async () => {
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {}, null);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
            await expect(gateway.authenticate({})).resolves.toEqual({ valid: true });
        });

        test('delegates to the configured AuthenticationService', async () => {
            const authenticationService = { authenticate: jest.fn(async () => ({ valid: false, reason: 'bad token' })) };
            const gateway = new McpGateway(fakeConnectionService(), fakeMcpRepository(), {}, authenticationService);
            gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests

            const result = await gateway.authenticate({ authorization: 'Bearer x' });

            expect(authenticationService.authenticate).toHaveBeenCalledWith({ authorization: 'Bearer x' });
            expect(result).toEqual({ valid: false, reason: 'bad token' });
        });
    });
});
