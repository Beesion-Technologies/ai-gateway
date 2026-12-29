// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Integration tests for the real AiGatewayBuilder wiring — McpGateway,
 * AgentGateway, Orchestrator and AuthorizationService built together via
 * AiGatewayBuilder.build(), instead of the mocked doubles used by the unit
 * tests in application/core/*.test.js.
 *
 * It needs no external service: it
 * drives AiGatewayBuilder with `persistence.usecases.*: { adapter: 'memory' }`
 * (a fully supported GatewayFactory axis — see GatewayFactory.js) and fake,
 * in-process MCP/Agent transports registered via addTransport(), so the
 * whole stack runs with zero external infrastructure.
 *
 * One exception: AuthorizationRepository (infraestructure/output/repository/
 * authorization/AuthorizationRepository.js) has no 'memory' variant — it's
 * hardcoded to MongoDbDocumentRepository. AuthorizationServiceBuilder builds
 * it unconditionally, so a real AiGatewayBuilder.build() cannot complete
 * without Mongo. Worked around here by passing a pre-built GatewayFactory
 * (a supported AiGatewayBuilder.build({factory}) override — see its
 * docstring) with buildAuthorizationRepository() swapped for an in-memory
 * double sharing the exact same interface AuthorizationService already
 * expects (see application/core/AuthorizationService.test.js's identical
 * double).
 */
const AiGatewayBuilder = require('../../infraestructure/build/AiGatewayBuilder.js');
const GatewayFactory = require('../../infraestructure/build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../infraestructure/build/McpConnectionsConfigParser.js');
const Helpers = require('@beesionllc/commons').Helpers;

class FakeAuthorizationRepository {
    constructor() {
        this.permissions = new Map();
        this.roles = new Map();
    }
    async getPermission(name) { return this.permissions.get(name) ?? null; }
    async getRole(name) { return this.roles.get(name) ?? null; }
    async savePermission(perm) { this.permissions.set(perm.name, perm); return perm; }
    async saveRole(role) { this.roles.set(role.name, role); return role; }
}

class FakeMcpClient {
    constructor(tools) { this._tools = tools; this.isConnected = false; }
    async connect() { this.isConnected = true; }
    async listTools() { return { tools: this._tools, nextCursor: null }; }
    async callTool(name, args) {
        const tool = this._tools.find(t => t.name === name);
        if (!tool) return { content: `unknown tool ${name}`, isError: true };
        return { content: `${name} called with ${JSON.stringify(args)}`, isError: false };
    }
}

class FakeAgentClient {
    constructor({ card, finalState = 'completed', resultText = 'done' } = {}) {
        this._card = card;
        this._finalState = finalState;
        this._resultText = resultText;
        this._taskPolls = new Map(); // taskId → poll count
        this.isConnected = false;
    }
    async connect() { this.isConnected = true; }
    async getCard() { return this._card; }
    async welcome() { return 'hello'; }
    async sendTask() { return { id: 'sub-task-1', status: { state: 'submitted' } }; }
    async getTask(taskId) {
        const polls = (this._taskPolls.get(taskId) ?? 0) + 1;
        this._taskPolls.set(taskId, polls);
        // Non-terminal on the first poll, terminal from the second poll onward —
        // exercises Orchestrator.delegateTask's polling loop for real.
        if (polls < 2) return { status: { state: 'working' } };
        return {
            status: { state: this._finalState },
            artifacts: [{ parts: [{ text: this._resultText }] }],
            usage: { inputTokens: 3, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0 }
        };
    }
}

/**
 * Builds a real AiGateway with in-memory persistence for every usecase and
 * no transports (startTransports() no-ops without config.transports — see
 * GatewayFactory.js).
 */
async function buildTestGateway(extraConfig = {}) {
    const config = {
        ...extraConfig,
        persistence: {
            usecases: {
                document: { adapter: 'memory' },
                mcp: { adapter: 'memory' },
                trace: { adapter: 'memory', prefix: 'test:' },
                approval: { adapter: 'memory', prefix: 'test:' },
                conversation: { adapter: 'memory', prefix: 'test' },
                exchange: { adapter: 'memory', prefix: 'test' },
                exchangeTrace: { adapter: 'memory', prefix: 'test' },
                ...(extraConfig.persistence?.usecases ?? {}),
            }
        }
    };
    const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
    gf.buildAuthorizationRepository = () => new FakeAuthorizationRepository();
    return new AiGatewayBuilder().build({ factory: gf });
}

describe('AiGateway integration (real wiring, in-memory persistence, fake transports)', () => {
    let warnSpy, logSpy;
    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => { warnSpy.mockRestore(); logSpy.mockRestore(); });

    describe('Tenants', () => {
        test('tenantList adds account, user and LLM counts; tenantCreate keeps the description', async () => {
            const aiGateway = await buildTestGateway({
                security: { apiKeyEncryptionSecret: 'integration-secret' },
                persistence: { usecases: { tenant: { adapter: 'memory' }, account: { adapter: 'memory' } } },
            });
            const acme = await aiGateway.tenantCreate('ACME', 'Main customer');
            await aiGateway.tenantCreate('Empty');
            const main = await aiGateway.accountCreate(acme.id, 'acme-main');
            await aiGateway.accountCreate(acme.id, 'acme-lab');
            await aiGateway.accountAddUser(main.id, 'juan', 'juan-key-123456');
            await aiGateway.accountAddUser(main.id, 'ana', 'ana-key-1234567');
            await aiGateway.tenantSetLlm(acme.id, 'Claude', 'sk-ant-x');

            const byName = Object.fromEntries((await aiGateway.tenantList()).map(t => [t.name, t]));
            expect(byName.ACME).toMatchObject({ description: 'Main customer', accountCount: 2, userCount: 2, llmCount: 1 });
            expect(byName.Empty).toMatchObject({ description: '', accountCount: 0, userCount: 0, llmCount: 0 });

            await expect(aiGateway.tenantUpdate(acme.id, { name: 'ACME Corp', description: 'Renamed' }))
                .resolves.toMatchObject({ id: acme.id, name: 'ACME Corp', description: 'Renamed', llms: expect.any(Object) });
            await expect(aiGateway.tenantUpdate(acme.id, { description: 'no name' })).rejects.toMatchObject({ httpStatus: 400 });
        });

        test('personal API keys: stored encrypted, read back only by their user, generated, never exposed', async () => {
            const aiGateway = await buildTestGateway({
                security: { apiKeyEncryptionSecret: 'integration-secret' },
                persistence: { usecases: { tenant: { adapter: 'memory' }, account: { adapter: 'memory' } } },
            });
            const as = (username) => ({ origin: { username, roles: [] } });
            const acme = await aiGateway.tenantCreate('ACME');
            const main = await aiGateway.accountCreate(acme.id, 'acme-main');
            const added = await aiGateway.accountAddUser(main.id, 'juan', 'juan-key-123456');
            await aiGateway.accountAddUser(main.id, 'ana');

            // Responses never carry the stored hash/ciphertext
            expect(added.users).toEqual([{ username: 'juan', hasApiKey: true, apikeyFromConfig: false }]);
            expect(JSON.stringify(await aiGateway.accountGet(main.id))).not.toMatch(/apikeyHash|apikeyEncrypted|juan-key/);
            expect(await aiGateway.accountListUsers(main.id)).toEqual([
                { username: 'juan', hasApiKey: true, apikeyFromConfig: false },
                { username: 'ana', hasApiKey: false, apikeyFromConfig: false },
            ]);

            // Each caller reads back only its own key
            expect(await aiGateway.accountMyApiKey(as('juan'))).toEqual({ username: 'juan', accountId: main.id, apikey: 'juan-key-123456' });
            expect(await aiGateway.accountMyApiKey(as('ana'))).toEqual({ username: 'ana', accountId: main.id, apikey: null });
            expect(await aiGateway.accountMyApiKey(as('nobody'))).toEqual({ username: 'nobody', accountId: null, apikey: null });

            // Generating replaces the key: the new one authenticates, the old one doesn't
            const { apikey } = await aiGateway.accountGenerateApiKey(main.id, 'ana');
            expect(apikey).toMatch(/^bz_us_[0-9a-f]{32}$/);
            expect(await aiGateway.accountMyApiKey(as('ana'))).toMatchObject({ apikey });
            const { apikey: regenerated } = await aiGateway.accountGenerateApiKey(main.id, 'juan');
            const accounts = aiGateway._accountService;
            expect(await accounts.resolveUserByApiKey(regenerated)).toMatchObject({ username: 'juan' });
            expect(await accounts.resolveUserByApiKey('juan-key-123456')).toBeNull();
            await expect(aiGateway.accountGenerateApiKey(main.id, 'nobody')).rejects.toMatchObject({ httpStatus: 404 });
        });

        test('users seeded with an apikey from config are flagged apikeyFromConfig (it is re-applied on restart)', async () => {
            const aiGateway = await buildTestGateway({
                security: { apiKeyEncryptionSecret: 'integration-secret' },
                persistence: { usecases: { tenant: { adapter: 'memory' }, account: { adapter: 'memory' } } },
                tenants: [{ name: 'ACME', accounts: [{ name: 'main', users: [{ username: 'svc', apikey: 'svc-key-123456' }, { username: 'jdoe' }] }] }],
            });
            const [acme] = await aiGateway.tenantList();
            const [main] = await aiGateway.accountListByTenant(acme.id);

            expect(main.users).toEqual([
                { username: 'svc', hasApiKey: true, apikeyFromConfig: true },
                { username: 'jdoe', hasApiKey: false, apikeyFromConfig: false },
            ]);
            expect(await aiGateway.accountMyApiKey({ origin: { username: 'svc', roles: [] } })).toMatchObject({ apikey: 'svc-key-123456' });
        });
    });

    describe('MCP connection lifecycle', () => {
        test('addConnection registers capabilities from the remote client, prefixed, and they become listable', async () => {
            const aiGateway = await buildTestGateway();
            aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient([
                { name: 'getInvoice', description: 'x', inputSchema: { type: 'object', properties: {} } }
            ]));

            await aiGateway.mcpAddConnection({ name: 'billing', transport: 'fake', implements: ['tools'], prefix: 'billing__' });
            const { tools } = await aiGateway.mcpListTools('billing');

            expect(tools).toHaveLength(1);
            expect(tools[0].name).toBe('billing__getInvoice');
            expect(tools[0].annotations).toMatchObject({ connection: 'billing', enabled: true });
        });
    });

    describe('authorization end-to-end through a2aCallTool (Orchestrator → AuthorizationService → McpGateway)', () => {
        async function setupAuthorizedGateway() {
            const aiGateway = await buildTestGateway();
            aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient([
                { name: 'getInvoice', inputSchema: { type: 'object', properties: {} } }
            ]));
            await aiGateway.mcpAddConnection({ name: 'billing', transport: 'fake', implements: ['tools'], prefix: 'billing__' });
            await aiGateway.a2aLoadAuthorization({
                permissions: [{ name: 'billing-read', tools: ['billing__getInvoice'] }],
                roles: [{ name: 'billing-viewer', permissions: ['billing-read'] }]
            });
            return aiGateway;
        }

        test('a role without a grant is denied and McpGateway is never reached', async () => {
            const aiGateway = await setupAuthorizedGateway();
            await expect(aiGateway.a2aCallTool('task-1', 'billing__getInvoice', {}, { origin: { roles: ['no-grants'] } }))
                .rejects.toThrow('Roles "no-grants" are not allowed to call tool "billing__getInvoice"');
        });

        test('mcpCallTool denial is a 403 (not a 500) so the HTTP adapter answers Forbidden', async () => {
            const aiGateway = await setupAuthorizedGateway();
            await expect(aiGateway.mcpCallTool('billing__getInvoice', {}, { origin: { roles: ['no-grants'] } }))
                .rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_FORBIDDEN' });
        });

        test('a role with the tool granted reaches the real MCP client and gets a real result', async () => {
            const aiGateway = await setupAuthorizedGateway();
            const result = await aiGateway.a2aCallTool('task-1', 'billing__getInvoice', { id: '1' }, { origin: { roles: ['billing-viewer'] } });
            expect(result.isError).toBe(false);
            expect(result.content).toContain('getInvoice called with');
        });

        test('the tool call is persisted to TraceRepository and retrievable via a2aGetTrace', async () => {
            const aiGateway = await setupAuthorizedGateway();
            await aiGateway.a2aCallTool('task-2', 'billing__getInvoice', {}, { origin: { roles: ['billing-viewer'] } });
            const trace = await aiGateway.a2aGetTrace('task-2');
            expect(trace.map(e => e.type)).toEqual(['mcp_call', 'mcp_result']);
        });
    });

    describe('authorization end-to-end through mcpCallTool (AiGateway → AuthorizationService → McpGateway)', () => {
        // Regression coverage for the fix landed 2026-08-26: mcpCallTool used to call
        // McpGateway.callTool directly with zero authorization check (unlike a2aCallTool,
        // which always enforced it) — a real gap since mcpCallTool is reachable directly
        // over the RPC dispatcher (mcp.callTool) with the caller's real metadata already
        // available. There was also a second, undocumented duplicate of this method
        // further down the file — removed as part of the same fix.
        async function setupAuthorizedGateway() {
            const aiGateway = await buildTestGateway();
            aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient([
                { name: 'getInvoice', inputSchema: { type: 'object', properties: {} } }
            ]));
            await aiGateway.mcpAddConnection({ name: 'billing', transport: 'fake', implements: ['tools'], prefix: 'billing__' });
            await aiGateway.a2aLoadAuthorization({
                permissions: [{ name: 'billing-read', tools: ['billing__getInvoice'] }],
                roles: [{ name: 'billing-viewer', permissions: ['billing-read'] }]
            });
            return aiGateway;
        }

        test('a role without a grant is denied and McpGateway is never reached', async () => {
            const aiGateway = await setupAuthorizedGateway();
            await expect(aiGateway.mcpCallTool('billing__getInvoice', {}, { origin: { roles: ['no-grants'] } }))
                .rejects.toThrow('Roles "no-grants" are not allowed to call tool "billing__getInvoice"');
        });

        test('a caller with no metadata at all is denied — no implicit bypass', async () => {
            const aiGateway = await setupAuthorizedGateway();
            await expect(aiGateway.mcpCallTool('billing__getInvoice', {}))
                .rejects.toThrow('Roles "" are not allowed to call tool "billing__getInvoice"');
        });

        test('a role with the tool granted reaches the real MCP client and gets a real result', async () => {
            const aiGateway = await setupAuthorizedGateway();
            const result = await aiGateway.mcpCallTool('billing__getInvoice', { id: '1' }, { origin: { roles: ['billing-viewer'] } });
            expect(result.isError).toBe(false);
            expect(result.content).toContain('getInvoice called with');
        });
    });

    describe('A2A delegation cycle: a2aSendTask → agent card resolution → trace persisted', () => {
        async function grantDebtorAgentSearch(aiGateway) {
            await aiGateway.a2aLoadAuthorization({
                permissions: [{ name: 'debtor-search', skills: ['debtorAgent__search'] }],
                roles: [{ name: 'debtor-user', permissions: ['debtor-search'] }]
            });
            return { origin: { roles: ['debtor-user'] } };
        }

        test('sendTask resolves the registered agent and returns its response', async () => {
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [{ id: 'search', name: 'search', description: 'find' }] };
            aiGateway._agentGateway.addTransport('fake-agent', () => new FakeAgentClient({ card }));
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent' });
            const metadata = await grantDebtorAgentSearch(aiGateway);

            const response = await aiGateway.a2aSendTask('debtorAgent', { message: { parts: [{ type: 'text', text: 'find 123' }], metadata: { skill: 'search' } } }, metadata);

            expect(response).toEqual({ id: 'sub-task-1', status: { state: 'submitted' } });
        });

        test('delegateTask (Orchestrator) polls the real AgentGateway-resolved client to a terminal state and persists a2a_result', async () => {
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [] };
            aiGateway._agentGateway.addTransport('fake-agent', () => new FakeAgentClient({ card, resultText: 'debtor found' }));
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent' });
            const metadata = await grantDebtorAgentSearch(aiGateway);

            const result = await aiGateway._orchestrator.delegateTask({
                parentTaskId: 'parent-1', agentName: 'debtorAgent', skill: 'search', instruction: 'find 123', metadata
            });

            expect(result.artifact).toBe('debtor found');
            expect(result.isError).toBe(false);

            const trace = await aiGateway.a2aGetTrace('parent-1');
            expect(trace.map(e => e.type)).toEqual(['agent_call', 'a2a_result']);
        });

        test('per-agent pipeline config registered via a2aRegister activates on sendTask', async () => {
            // Regression test for the path mismatch fixed 2026-08-26: AgentGateway.register()
            // stores the pipeline config at card.metadata.pipeline, and Orchestrator.sendTask()
            // now reads it from that same path (previously read card.metadata.config.pipeline,
            // a path register() never wrote to, so the handler chain silently never ran).
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [] };
            aiGateway._agentGateway.addTransport('fake-agent', () => new FakeAgentClient({ card }));
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent', pipeline: { input: ['always-block'] } });
            const metadata = await grantDebtorAgentSearch(aiGateway);

            let calledCount = 0;
            aiGateway._orchestrator.registerHandler('always-block', {
                handleInput: async (ctx) => { calledCount++; ctx.block('should have blocked'); }
            });

            const registeredCard = await aiGateway.a2aGetCard('debtorAgent');
            expect(registeredCard.metadata.pipeline).toEqual({ input: ['always-block'] });

            await expect(aiGateway.a2aSendTask('debtorAgent', { message: { parts: [{ type: 'text', text: 'hi' }], metadata: { skill: 'search' } } }, metadata))
                .rejects.toThrow('Input blocked: should have blocked');
            expect(calledCount).toBe(1);
        });

        test('a delegation chain already at MAX_HOPS is rejected before ever reaching the real AgentGateway/client', async () => {
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [] };
            const client = new FakeAgentClient({ card });
            aiGateway._agentGateway.addTransport('fake-agent', () => client);
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent' });
            const metadata = await grantDebtorAgentSearch(aiGateway);

            const sendTaskSpy = jest.spyOn(client, 'sendTask');

            await expect(aiGateway._orchestrator.delegateTask({
                parentTaskId: 'parent-1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                metadata: { ...metadata, hopCount: 10 }
            })).rejects.toThrow('429 Loop Limit Exceeded');
            expect(sendTaskSpy).not.toHaveBeenCalled();

            const trace = await aiGateway.a2aGetTrace('parent-1');
            expect(trace.map(e => e.type)).toEqual(['hop_limit_exceeded']);
        });

        // An agent server delegates with its task's metadata (roles and username at the top level, no
        // origin) and the end user's identity in the RPC envelope, which the transport resolves into
        // the second argument (IdentityResolver, trusted service).
        test('a2aDelegateTask authorizes with the identity the transport resolved, not with the task metadata', async () => {
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [] };
            aiGateway._agentGateway.addTransport('fake-agent', () => new FakeAgentClient({ card, resultText: 'debtor found' }));
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent' });
            const resolved = await grantDebtorAgentSearch(aiGateway);

            const result = await aiGateway.a2aDelegateTask({
                parentTaskId: 'parent-1', agentName: 'debtorAgent', skill: 'search', instruction: 'find 123',
                metadata: { agent: 'accountAgent', roles: ['debtor-user'], username: 'jdoe', conversationId: 'c1' }
            }, resolved);

            expect(result.artifact).toBe('debtor found');
            const trace = await aiGateway.a2aGetTrace('parent-1');
            const call = trace.find(e => e.type === 'agent_call');
            expect(call.data?.metadata ?? call.metadata).toEqual(expect.objectContaining({ conversationId: 'c1', origin: resolved.origin }));
        });

        test('a2aDelegateTask ignores an origin the caller writes in the task metadata', async () => {
            const aiGateway = await buildTestGateway();
            const card = { name: 'debtorAgent', description: 'x', skills: [] };
            const client = new FakeAgentClient({ card });
            aiGateway._agentGateway.addTransport('fake-agent', () => client);
            await aiGateway.a2aAddConnection({ name: 'agentConn', transport: 'fake-agent' });
            await aiGateway.a2aRegister('agentConn', { name: 'debtorAgent' });
            await grantDebtorAgentSearch(aiGateway);
            const sendTaskSpy = jest.spyOn(client, 'sendTask');

            await expect(aiGateway.a2aDelegateTask({
                parentTaskId: 'parent-1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                metadata: { origin: { roles: ['debtor-user'], username: 'forged' } }
            }, { origin: { roles: ['viewer'], username: 'jdoe' } })).rejects.toThrow('Roles "viewer" are not allowed to delegate to skill "debtorAgent__search"');
            expect(sendTaskSpy).not.toHaveBeenCalled();
        });
    });

    describe('Secure Data end-to-end (real guard, regex filter, fake LLM adapter)', () => {
        const usage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 0 };

        /** LLM adapter double: records what it received, answers with `reply(request)`. */
        function fakeLlm(reply) {
            return {
                id: 'Fake',
                card: null,
                send: jest.fn(async (apiKey, request) => ({ message: null, toolCalls: [], stopReason: 'end_turn', usage, latency: 1, ...reply(request) })),
            };
        }

        const dataProtectionConfig = {
            aiCredentials: [{ account: 'any', agent: 'Fake', apiKey: 'not-needed' }],
            security: {
                apiKeyEncryptionSecret: 'integration-secret',
                dataProtection: {
                    filters: [{ name: 'regex', type: 'regex' }],
                    rules: {
                        input: [
                            { entity: 'CREDIT_CARD', action: 'BLOCK', threshold: 0.85 },
                            { entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
                            { entity: 'IP_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
                            { entity: 'PHONE_NUMBER', action: 'REPLACE', threshold: 0.7 },
                        ],
                        output: [{ entity: 'API_KEY', action: 'MASK', threshold: 0.8 }],
                    },
                },
            },
            persistence: { usecases: { secureDataVault: { adapter: 'memory' } } },
        };

        const request = (content) => ({ llm: { id: 'Fake' }, messages: [{ role: 'user', content }] });

        test('llmCall: the LLM gets tokens, the caller gets real values (caso de prueba 1)', async () => {
            const aiGateway = await buildTestGateway(dataProtectionConfig);
            const llm = fakeLlm(() => ({ message: 'Entendido, enviaré el reporte a <EMAIL_ADDRESS_1>.' }));
            aiGateway.llmRegisterAdapter(llm);

            const response = await aiGateway.llmCall(request('Por favor envía un reporte a carlos@empresa.com y a la IP 192.168.1.50'));

            expect(llm.send.mock.calls[0][1].messages[0].content).toBe('Por favor envía un reporte a <EMAIL_ADDRESS_1> y a la IP <IP_ADDRESS_1>');
            expect(response.message).toBe('Entendido, enviaré el reporte a carlos@empresa.com.');
        });

        test('llmCall: blocked data never reaches the LLM and maps to HTTP 400 (caso de prueba 2)', async () => {
            const aiGateway = await buildTestGateway(dataProtectionConfig);
            const llm = fakeLlm(() => ({ message: 'x' }));
            aiGateway.llmRegisterAdapter(llm);

            const err = await aiGateway.llmCall(request('Mi tarjeta de crédito es 4532 0123 4567 8910')).catch(e => e);

            expect(err).toMatchObject({ httpStatus: 400, code: 'SENSITIVE_DATA_POLICY_VIOLATION', entities: ['CREDIT_CARD'] });
            expect(llm.send).not.toHaveBeenCalled();
        });

        test('a2aSend over two turns: consistent substitutes, tools get real values, traces stay clean (casos de prueba 4, 5, 6 y 7)', async () => {
            const aiGateway = await buildTestGateway(dataProtectionConfig);
            let turn = 0;
            const llm = fakeLlm((req) => (++turn === 1
                ? { stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'send_mail', input: { to: '<EMAIL_ADDRESS_1>', phone: req.messages[0].content.match(/11 \d{4}-\d{4}/)[0] } }] }
                : { message: 'Listo, avisé a <EMAIL_ADDRESS_1>. Usá sk-ant-api03-abcdefghijklmnopqrstuvwxyz123' }));
            aiGateway.llmRegisterAdapter(llm);

            const content = 'Avisale a carlos@empresa.com al 11 4567-8901';
            const first = await aiGateway.a2aSend('task-sd', { turn: 1, ...request(content) }, { isFirstTurn: true, taskContext: { agentName: 'a' } });
            expect(first.toolCalls[0].input).toEqual({ to: 'carlos@empresa.com', phone: '11 4567-8901' });

            const history = [
                { role: 'user', content },
                { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_mail', arguments: JSON.stringify(first.toolCalls[0].input) } }] },
                { role: 'tool', tool_call_id: 'c1', content: 'enviado a carlos@empresa.com' },
            ];
            const second = await aiGateway.a2aSend('task-sd', { turn: 2, llm: { id: 'Fake' }, messages: history }, { turns: 2 });

            const turn1Sent = JSON.stringify(llm.send.mock.calls[0][1]);
            const turn2Sent = JSON.stringify(llm.send.mock.calls[1][1]);
            const fakePhone = llm.send.mock.calls[0][1].messages[0].content.match(/11 \d{4}-\d{4}/)[0];
            for (const sent of [turn1Sent, turn2Sent]) {
                expect(sent).not.toContain('carlos@empresa.com');
                expect(sent).not.toContain('4567-8901');
                expect(sent).toContain('<EMAIL_ADDRESS_1>');
                expect(sent).toContain(fakePhone);
            }
            expect(second.message).toBe('Listo, avisé a carlos@empresa.com. Usá <API_KEY>');

            const trace = JSON.stringify(await aiGateway.a2aGetTrace('task-sd'));
            expect(trace).not.toContain('carlos@empresa.com');
            expect(trace).not.toContain('4567-8901');
            expect(trace).toContain('pii_detected');
        });

        test('an invalid policy stops the gateway from starting (caso de prueba 16)', async () => {
            const invalid = JSON.parse(JSON.stringify(dataProtectionConfig));
            invalid.security.dataProtection.rules.input.push({ entity: 'API_KEY', action: 'REPLACE' });
            await expect(buildTestGateway(invalid)).rejects.toThrow('REPLACE is not allowed for "API_KEY"');
        });

        test('ANONYMIZE/REPLACE without apiKeyEncryptionSecret stops the gateway from starting', async () => {
            const invalid = JSON.parse(JSON.stringify(dataProtectionConfig));
            delete invalid.security.apiKeyEncryptionSecret;
            await expect(buildTestGateway(invalid)).rejects.toThrow('apiKeyEncryptionSecret is required');
        });

        test('without security.dataProtection protection is off and calls pass through untouched (caso de prueba 11)', async () => {
            const aiGateway = await buildTestGateway({ aiCredentials: dataProtectionConfig.aiCredentials });
            const llm = fakeLlm(() => ({ message: 'ok' }));
            aiGateway.llmRegisterAdapter(llm);

            await aiGateway.llmCall(request('tarjeta 4532 0123 4567 8910'));

            expect(llm.send.mock.calls[0][1].messages[0].content).toBe('tarjeta 4532 0123 4567 8910');
            expect(await aiGateway.secureDataGetPolicy()).toMatchObject({ source: 'none', enabled: false });
        });

        describe('configurations, versions and per-Tenant assignment', () => {
            const brasil = {
                filters: [{ name: 'regex', type: 'regex' }],
                rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 }] },
            };
            const argentina = {
                filters: [{ name: 'regex', type: 'regex' }],
                rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK', threshold: 0.7 }] },
            };
            const multiTenant = {
                aiCredentials: dataProtectionConfig.aiCredentials,
                security: {
                    apiKeyEncryptionSecret: 'integration-secret',
                    dataProtection: {
                        default: 'empresa-y-argentina@1.1.0',
                        configurations: {
                            'empresa-y-argentina': { versions: { '1.1.0': argentina } },
                            'empresa-x-brasil': {
                                versions: { '1.5.2': brasil },
                                tests: [{ name: 'el email pasa a token', versions: '^1.5.0', text: 'a ana@x.com', expect: { sentToLlm: 'a <EMAIL_ADDRESS_1>' } }],
                            },
                        },
                    },
                },
                persistence: { usecases: { secureDataVault: { adapter: 'memory' }, tenant: { adapter: 'memory' }, account: { adapter: 'memory' } } },
            };
            const sent = (llm) => llm.send.mock.calls.at(-1)[1].messages[0].content;
            const from = (username, content, taskId) => [request(content), { origin: { username, roles: [] }, ...(taskId ? { taskId } : {}) }];

            async function setup() {
                const aiGateway = await buildTestGateway(multiTenant);
                const llm = fakeLlm(() => ({ message: 'ok' }));
                aiGateway.llmRegisterAdapter(llm);
                const acme = await aiGateway.tenantCreate('ACME');
                const account = await aiGateway.accountCreate(acme.id, 'acme-main');
                await aiGateway.accountAddUser(account.id, 'juan', 'juan-key-123456');
                await aiGateway.tenantSetDataProtection(acme.id, 'empresa-x-brasil@1.5.2');
                return { aiGateway, llm, acme };
            }

            test('each Tenant gets its version; callers without one get the default (casos 22–23)', async () => {
                const { aiGateway, llm } = await setup();
                await aiGateway.llmCall(...from('juan', 'mail ana@x.com'));
                expect(sent(llm)).toBe('mail <EMAIL_ADDRESS_1>');      // empresa-x-brasil@1.5.2 (ANONYMIZE)
                await aiGateway.llmCall(...from('anonimo', 'mail ana@x.com'));
                expect(sent(llm)).toBe('mail <EMAIL_ADDRESS>');        // default: empresa-y-argentina@1.1.0 (MASK)
            });

            test('draft → publish → assign; publishing alone changes nothing (caso 25)', async () => {
                const { aiGateway, llm, acme } = await setup();
                await aiGateway.secureDataSaveDraft('empresa-x-brasil', { policy: { ...brasil, rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'BLOCK' }] } } });
                const draft = await aiGateway.secureDataGetDraft('empresa-x-brasil');
                expect(draft).toMatchObject({ baseVersion: '1.5.2', suggested: { bump: 'minor', version: '1.6.0' } });
                expect(draft.policyYaml).toContain('BLOCK');

                // The config case expects a token: the BLOCK version fails it, so it can't be assigned.
                const v = await aiGateway.secureDataPublishVersion('empresa-x-brasil', { bump: 'minor', notes: 'bloquear emails' });
                expect(v).toMatchObject({ version: '1.6.0', selfTest: { status: 'failed' } });
                await expect(aiGateway.tenantSetDataProtection(acme.id, 'empresa-x-brasil@1.6.0')).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TESTS_FAILING' });

                await aiGateway.llmCall(...from('juan', 'mail ana@x.com'));
                expect(sent(llm)).toBe('mail <EMAIL_ADDRESS_1>');      // still 1.5.2
                expect((await aiGateway.secureDataGetConfiguration('empresa-x-brasil')).versions.map(x => [x.version, x.assignedTo.length])).toEqual([['1.5.2', 1], ['1.6.0', 0]]);
            });

            test('a test case that fails on an assigned version is rejected; with a narrower range it is saved (caso 30)', async () => {
                const { aiGateway } = await setup();
                const failing = { name: 'el email se bloquea', versions: '^1.5.0', text: 'a ana@x.com', expect: { blocked: true } };
                await expect(aiGateway.secureDataCreateTest('empresa-x-brasil', failing)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TEST_FAILS_ON_ASSIGNED' });
                const { test } = await aiGateway.secureDataCreateTest('empresa-x-brasil', { ...failing, versions: '>=1.6.0' });
                expect(test.versions).toBe('>=1.6.0');
                expect((await aiGateway.secureDataListTests('empresa-x-brasil', { version: '1.5.2' })).map(t => t.name)).toEqual(['el email pasa a token']);
            });

            test('a task keeps its version when the Tenant gets another (caso 32)', async () => {
                const { aiGateway, acme } = await setup();
                await aiGateway.secureDataSaveDraft('empresa-x-brasil', { policy: { ...brasil, rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK', threshold: 0.7 }] } } });
                await aiGateway.secureDataPublishVersion('empresa-x-brasil', { version: '2.0.0' });
                await aiGateway.tenantSetDataProtection(acme.id, 'empresa-x-brasil@2.0.0');

                // A task that started on 1.5.2 (turn 1) still gets tokens in turn 2; a new task gets MASK (2.0.0).
                const orchestrator = aiGateway._orchestrator;
                const turn = (taskId) => orchestrator._llmCallGuarded(request('mail ana@x.com'), { origin: { username: 'juan', roles: [] } }, taskId);
                expect((await turn('task-A')).protectedRequest.messages[0].content).toBe('mail <EMAIL_ADDRESS>'); // task-A starts now, on 2.0.0
                await aiGateway.tenantSetDataProtection(acme.id, 'empresa-x-brasil@1.5.2');
                expect((await turn('task-A')).protectedRequest.messages[0].content).toBe('mail <EMAIL_ADDRESS>'); // keeps 2.0.0
                expect((await turn('task-B')).protectedRequest.messages[0].content).toBe('mail <EMAIL_ADDRESS_1>'); // new task, 1.5.2
            });

            test('UI helpers: test expectations as YAML; a draft from the latest version, or the template when there is none', async () => {
                const { aiGateway } = await setup();
                const { test } = await aiGateway.secureDataCreateTest('empresa-x-brasil', { name: 'yaml', versions: '', description: '', text: 'a ana@x.com', expectYaml: 'sentToLlm: a <EMAIL_ADDRESS_1>\n' });
                expect(test).toMatchObject({ versions: '*', expect: { sentToLlm: 'a <EMAIL_ADDRESS_1>' } });
                expect(test.description).toBeUndefined();
                const listed = (await aiGateway.secureDataListTests('empresa-x-brasil')).find(t => t.name === 'yaml');
                expect(listed.expectYaml).toBe('sentToLlm: a <EMAIL_ADDRESS_1>\n');
                await expect(aiGateway.secureDataCreateTest('empresa-x-brasil', { name: 'mal', text: 'x', expectYaml: 'a: [' })).rejects.toMatchObject({ httpStatus: 400 });

                expect(await aiGateway.secureDataSaveDraft('empresa-x-brasil', { fromVersion: 'latest' })).toMatchObject({ baseVersion: '1.5.2', policy: brasil });
                await aiGateway.secureDataCreateConfiguration({ name: 'nueva', description: 'vacía' });
                const fromTemplate = await aiGateway.secureDataSaveDraft('nueva', { fromVersion: 'latest' });
                expect(fromTemplate).toMatchObject({ baseVersion: null, suggested: { version: '1.0.0' } });
                expect(fromTemplate.policyYaml).toContain('filters:');
            });

            test('retire: an assigned version can’t be retired (caso 31)', async () => {
                const { aiGateway } = await setup();
                await expect(aiGateway.secureDataRetireVersion('empresa-x-brasil', '1.5.2')).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_IN_USE' });
                await expect(aiGateway.secureDataRetireVersion('empresa-y-argentina', '1.1.0')).rejects.toMatchObject({ httpStatus: 409 }); // the default
            });
        });

        describe('runtime policy API (no redeploy)', () => {
            const policy = dataProtectionConfig.security.dataProtection;
            const withSecretOnly = { aiCredentials: dataProtectionConfig.aiCredentials, security: { apiKeyEncryptionSecret: 'integration-secret' } };

            test('PUT enables protection on a running gateway; enabled:false turns it off again', async () => {
                const aiGateway = await buildTestGateway(withSecretOnly);
                const llm = fakeLlm(() => ({ message: 'ok' }));
                aiGateway.llmRegisterAdapter(llm);

                const state = await aiGateway.secureDataSetPolicy(policy, { origin: { username: 'ana' } });
                expect(state).toMatchObject({ source: 'api', enabled: true, configuration: 'default-api', version: '1.0.0', updatedBy: 'ana' });
                await expect(aiGateway.llmCall(request('tarjeta 4532 0123 4567 8910'))).rejects.toMatchObject({ httpStatus: 400 });

                await aiGateway.secureDataSetPolicy({ ...policy, enabled: false });
                await aiGateway.llmCall(request('mail a@x.com'));
                expect(llm.send.mock.calls.at(-1)[1].messages[0].content).toBe('mail a@x.com');
            });

            test('an invalid policy is rejected with 400 and the one in effect stays', async () => {
                const aiGateway = await buildTestGateway(dataProtectionConfig);
                const invalid = { ...policy, rules: { input: [{ entity: 'API_KEY', action: 'REPLACE' }] } };

                await expect(aiGateway.secureDataSetPolicy(invalid)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
                expect(await aiGateway.secureDataGetPolicy()).toMatchObject({ source: 'config', enabled: true });
            });

            test('DELETE goes back to the config policy', async () => {
                const aiGateway = await buildTestGateway(dataProtectionConfig);
                await aiGateway.secureDataSetPolicy({ ...policy, mode: 'monitor' });
                expect((await aiGateway.secureDataGetPolicy()).policy.mode).toBe('monitor');

                expect(await aiGateway.secureDataResetPolicy()).toMatchObject({ source: 'config', policy });
            });

            test('preview: in-effect policy or an unsaved one, nothing sent to any LLM', async () => {
                const aiGateway = await buildTestGateway(dataProtectionConfig);
                const llm = fakeLlm(() => ({ message: 'x' }));
                aiGateway.llmRegisterAdapter(llm);

                const inEffect = await aiGateway.secureDataPreview({ text: 'mail a@x.com', llmResponse: 'ok <EMAIL_ADDRESS_1>' });
                expect(inEffect.sentToLlm[0].content).toBe('mail <EMAIL_ADDRESS_1>');
                expect(inEffect.llmResponse.toClient).toBe('ok a@x.com');

                const draft = await aiGateway.secureDataPreview({ text: 'mail a@x.com', policy: { ...policy, rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }] } } });
                expect(draft.sentToLlm[0].content).toBe('mail <EMAIL_ADDRESS>');
                expect((await aiGateway.secureDataGetPolicy()).policy).toEqual(policy); // draft not applied

                await expect(aiGateway.secureDataPreview({ text: 'x', policy: { ...policy, rules: { input: [{ entity: 'API_KEY', action: 'REPLACE' }] } } }))
                    .rejects.toMatchObject({ httpStatus: 400 });
                expect(llm.send).not.toHaveBeenCalled();
                expect((await aiGateway.secureDataPreview({ text: 'hola' })).durationMs).toEqual(expect.any(Number));
            });

            test('llmCall debug: the four steps when security.dataProtectionDebug is on, unavailable otherwise', async () => {
                const llmReply = () => ({ message: 'escribí a <EMAIL_ADDRESS_1>' });
                const on = await buildTestGateway({ ...dataProtectionConfig, security: { ...dataProtectionConfig.security, dataProtectionDebug: true } });
                on.llmRegisterAdapter(fakeLlm(llmReply));
                const res = await on.llmCall(request('mail a carlos@empresa.com'), {}, { debug: true });

                expect(res.message).toBe('escribí a carlos@empresa.com');
                expect(res.secureDataDebug).toMatchObject({
                    available: true,
                    originalRequest: { messages: [{ content: 'mail a carlos@empresa.com' }] },
                    protectedRequest: { messages: [{ content: 'mail a <EMAIL_ADDRESS_1>' }] },
                    providerResponse: { message: 'escribí a <EMAIL_ADDRESS_1>' },
                    clientResponse: { message: 'escribí a carlos@empresa.com' },
                });

                const off = await buildTestGateway(dataProtectionConfig);
                off.llmRegisterAdapter(fakeLlm(llmReply));
                const plain = await off.llmCall(request('mail a carlos@empresa.com'), {}, { debug: true });
                expect(plain.secureDataDebug).toMatchObject({ available: false });
                expect(JSON.stringify(plain)).not.toContain('<EMAIL_ADDRESS_1>');
                // The cost comes with debug either way (null when the model has no price).
                expect(res.cost).toEqual({ costUsd: null, costMicroUsd: null, costNanoUsd: null, priceVersion: null });
                expect(plain.cost).toEqual({ costUsd: null, costMicroUsd: null, costNanoUsd: null, priceVersion: null });

                const noDebug = await off.llmCall(request('hola'));
                expect(noDebug.secureDataDebug).toBeUndefined();
                expect(noDebug.cost).toBeUndefined();
            });

            test('llmCall debug: `accumulated` adds up the calls of the API key\'s user and of that key, this one included', async () => {
                const aiGateway = await buildTestGateway({ ...dataProtectionConfig, persistence: { usecases: { usage: { adapter: 'memory', flushSeconds: 0 } } } });
                aiGateway.llmRegisterAdapter(fakeLlm(() => ({ message: 'ok' })));
                const jdoe = (credentialId) => ({ origin: { username: 'jdoe', credentialId } });

                const first = await aiGateway.llmCall(request('hola'), jdoe('ak_a'), { debug: true });
                expect(first.accumulated).toMatchObject({ username: 'jdoe', credentialId: 'ak_a', user: { requests: 1 }, apiKey: { requests: 1 } });

                await aiGateway.llmCall(request('hola'), jdoe('ak_b'));                     // another key of the same user
                const third = await aiGateway.llmCall(request('hola'), jdoe('ak_a'), { debug: true });
                expect(third.accumulated).toMatchObject({ user: { requests: 3, costMicroUsd: 0, unpricedRequests: 3 }, apiKey: { requests: 2 } });
                expect((await aiGateway.llmCall(request('hola'), jdoe('ak_a'))).accumulated).toBeUndefined(); // only with debug

                const noUsage = await buildTestGateway(dataProtectionConfig);
                noUsage.llmRegisterAdapter(fakeLlm(() => ({ message: 'ok' })));
                expect((await noUsage.llmCall(request('hola'), jdoe('ak_a'), { debug: true })).accumulated).toBeNull();
            });

            test('self-tests: a failing policy at startup disables LLM calls until a passing one is set', async () => {
                const failing = { ...policy, tests: [{ name: 'tarjeta bloqueada', text: 'hola', expect: { blocked: true } }] };
                const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
                const aiGateway = await buildTestGateway({ ...dataProtectionConfig, security: { ...dataProtectionConfig.security, dataProtection: failing } });
                const llm = fakeLlm(() => ({ message: 'ok' }));
                aiGateway.llmRegisterAdapter(llm);

                expect((await aiGateway.secureDataGetPolicy()).selfTest).toMatchObject({ status: 'failed', failed: 1 });
                await expect(aiGateway.llmCall(request('hola'))).rejects.toMatchObject({ httpStatus: 503, code: 'SECURE_DATA_SELF_TEST_FAILED', failedTests: ['tarjeta bloqueada'] });
                expect(llm.send).not.toHaveBeenCalled();

                // The config's tests became test cases of `default` (^1.0.0): a draft is tested against them too.
                const [broken] = await aiGateway.secureDataListTests('default');
                expect(broken).toMatchObject({ name: 'tarjeta bloqueada', versions: '^1.0.0' });
                expect((await aiGateway.secureDataRunSelfTests({ policy })).status).toBe('failed');
                await expect(aiGateway.llmCall(request('hola'))).rejects.toMatchObject({ httpStatus: 503 }); // a draft run doesn't apply

                // Fixing the case (it passes on the assigned version, so it's saved) + a re-run re-enables the calls.
                const fixed = await aiGateway.secureDataUpdateTest('default', broken.id, { ...broken, name: 'hola no bloquea', expect: { blocked: false } });
                expect(fixed.results).toEqual([expect.objectContaining({ version: '1.0.0', passed: true, assignedTo: ['default'] })]);
                expect((await aiGateway.secureDataRunSelfTests()).status).toBe('passed');
                await expect(aiGateway.llmCall(request('hola'))).resolves.toMatchObject({ message: 'ok' });

                // The former API publishes into its own configuration (`default-api`): the config's cases don't apply to it.
                expect(await aiGateway.secureDataSetPolicy(policy)).toMatchObject({ configuration: 'default-api', version: '1.0.0', selfTest: { status: 'none' } });
                warn.mockRestore();
            });

            test('YAML: the policy is returned as policyYaml and can be saved / previewed / self-tested as YAML', async () => {
                const aiGateway = await buildTestGateway(dataProtectionConfig);
                const state = await aiGateway.secureDataGetPolicy();
                expect(state.policyYaml).toContain('EMAIL_ADDRESS');
                expect(state.templateYaml).toContain('filters:');

                const yamlPolicy = 'filters:\n  - { name: regex, type: regex }\nrules:\n  input:\n    - { entity: EMAIL_ADDRESS, action: MASK }\n';
                const saved = await aiGateway.secureDataSetPolicy({ policyYaml: yamlPolicy });
                expect(saved).toMatchObject({ source: 'api', policy: { rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }] } } });
                expect(saved.policyYaml).toContain('action: MASK');

                await expect(aiGateway.secureDataSetPolicy({ policyYaml: 'filters: [ {name: x' })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
                expect((await aiGateway.secureDataGetPolicy()).policy.rules.input[0].action).toBe('MASK'); // unchanged

                const preview = await aiGateway.secureDataPreview({ text: 'mail a@x.com', policyYaml: yamlPolicy.replace('MASK', 'ANONYMIZE') });
                expect(preview.sentToLlmText).toBe('mail <EMAIL_ADDRESS_1>');
                const draft = await aiGateway.secureDataRunSelfTests({ policyYaml: yamlPolicy + 'tests:\n  - { name: t, text: "a@x.com", expect: { sentToLlm: "<EMAIL_ADDRESS>" } }\n' });
                expect(draft.status).toBe('passed');
            });

            test('security.dataProtectionAdminRoles restricts who can change it', async () => {
                const aiGateway = await buildTestGateway({ ...withSecretOnly, security: { ...withSecretOnly.security, dataProtectionAdminRoles: ['gateway-admin'] } });
                await expect(aiGateway.secureDataSetPolicy(policy, { origin: { roles: ['viewer'] } })).rejects.toMatchObject({ httpStatus: 403 });
                await expect(aiGateway.secureDataSetPolicy(policy, { origin: { roles: ['gateway-admin'] } })).resolves.toMatchObject({ enabled: true });
            });
        });
    });

    describe('LLM model selection (OpenAI-compatible endpoint)', () => {
        const ADMIN = { origin: { username: 'admin', roles: ['gateway-admin'] } };
        const adapter = (id, models) => ({ id, send: jest.fn(), card: { id, models: models.map(m => ({ id: m })) } });

        test('the built-in cards resolve; unknown model → 404 model_not_found', async () => {
            const aiGateway = await buildTestGateway();

            expect(await aiGateway.llmResolveModel('claude-sonnet-4-6')).toMatchObject({ adapterId: 'Claude', providerModel: 'claude-sonnet-4-6' });
            expect(await aiGateway.llmResolveModel('gpt-4o-mini')).toMatchObject({ adapterId: 'OpenAI' });
            await expect(aiGateway.llmResolveModel('gpt-unknown-model')).rejects.toMatchObject({ httpStatus: 404, code: 'model_not_found' });
            expect((await aiGateway.llmListAllModels()).map(m => m.adapterId)).toEqual(expect.arrayContaining(['Claude', 'OpenAI', 'Gemini', 'Blazedpath']));
        });

        test('llmRegisterAdapter after build: its models resolve; a repeated model fails, suggesting the prefix', async () => {
            const aiGateway = await buildTestGateway();
            aiGateway.llmRegisterAdapter(adapter('Groq', ['llama-3.3-70b']));

            expect(await aiGateway.llmResolveModel('llama-3.3-70b')).toMatchObject({ adapterId: 'Groq' });
            expect(() => aiGateway.llmRegisterAdapter(adapter('OpenRouter', ['llama-3.3-70b']))).toThrow('as "OpenRouter/llama-3.3-70b"');
            aiGateway.llmRegisterAdapter(adapter('OpenRouter', ['OpenRouter/llama-3.3-70b']));
            expect(await aiGateway.llmResolveModel('OpenRouter/llama-3.3-70b')).toMatchObject({ adapterId: 'OpenRouter', providerModel: 'llama-3.3-70b' });
        });

        test('models added through the API resolve right away; security.llmModelAdminRoles restricts changes', async () => {
            const aiGateway = await buildTestGateway({ security: { llmModelAdminRoles: ['gateway-admin'] } });

            await expect(aiGateway.llmSaveModel('Claude', 'claude-new', {}, { origin: { roles: ['viewer'] } })).rejects.toMatchObject({ httpStatus: 403 });
            await aiGateway.llmSaveModel('Claude', 'claude-new', { name: 'New' }, ADMIN);
            expect(await aiGateway.llmResolveModel('claude-new')).toMatchObject({ adapterId: 'Claude' });
            expect(await aiGateway.llmListModels('Claude')).toContainEqual(expect.objectContaining({ id: 'claude-new', source: 'repository' }));

            await expect(aiGateway.llmSaveModel('Claude', 'claude-sonnet-4-6', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 409, code: 'LLM_MODEL_IN_CARD' });
            await aiGateway.llmDeleteModel('Claude', 'claude-new', ADMIN);
            await expect(aiGateway.llmResolveModel('claude-new')).rejects.toMatchObject({ httpStatus: 404 });
        });
    });

    describe('authorization seed (config `authorization:`)', () => {
        const as = (role) => ({ origin: { roles: [role] } });
        let log;
        beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
        afterEach(() => log.mockRestore());

        test('roles and permissions from the config are loaded at build time (wildcards included)', async () => {
            const aiGateway = await buildTestGateway({
                authorization: {
                    permissions: [{ name: 'invoicing_all', tools: ['invoicing__*'] }],
                    roles: [{ name: 'architect', permissions: ['invoicing_all'] }]
                }
            });
            expect(await aiGateway.a2aIsToolAllowed('invoicing__get_invoices', as('architect'))).toBe(true);
            expect(await aiGateway.a2aIsToolAllowed('billing__getInvoice', as('architect'))).toBe(false);
            expect(await aiGateway.a2aIsToolAllowed('invoicing__get_invoices', as('viewer'))).toBe(false);
        });

        test('without a seed nothing is granted (deny by default)', async () => {
            const aiGateway = await buildTestGateway();
            expect(await aiGateway.a2aIsToolAllowed('invoicing__get_invoices', as('architect'))).toBe(false);
        });

        test('grant listings resolve the requested role, or the caller roles in the legacy form', async () => {
            const aiGateway = await buildTestGateway({
                authorization: {
                    permissions: [{ name: 'invoicing_all', tools: ['invoicing__*'] }],
                    roles: [{ name: 'architect', permissions: ['invoicing_all'] }]
                }
            });
            expect(await aiGateway.a2aListToolsForRole('architect', as('viewer'))).toEqual(['invoicing__*']);
            expect(await aiGateway.a2aListToolsForRole(as('architect'))).toEqual(['invoicing__*']);
            expect(await aiGateway.a2aListToolsForRole(as('viewer'))).toEqual([]);
        });

        test('a2aLoadAuthorization answers a summary, never the service (no repository/connection leak)', async () => {
            const aiGateway = await buildTestGateway();
            const result = await aiGateway.a2aLoadAuthorization({
                permissions: [{ name: 'p', tools: ['t'] }], roles: [{ name: 'r', permissions: ['p'] }]
            });
            expect(result).toEqual({ loaded: true, permissions: 1, roles: 1 });
        });

        test('an entry without a name fails the build', async () => {
            await expect(buildTestGateway({ authorization: { roles: [{ permissions: ['x'] }] } }))
                .rejects.toThrow('every authorization permission/role requires a name');
        });
    });
});
