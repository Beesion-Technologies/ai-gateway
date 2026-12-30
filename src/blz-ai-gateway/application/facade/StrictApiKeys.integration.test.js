// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * security.strictApiKeys: what a personal API key may use is what its roles grant, in every kind.
 * Real builder and stages; only the backend MCP servers are fake.
 */
const AiGatewayBuilder = require('../../infraestructure/build/AiGatewayBuilder.js');
const GatewayFactory = require('../../infraestructure/build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../infraestructure/build/McpConnectionsConfigParser.js');
const { AccessPolicy } = require('../core/security/AccessPolicy.js');
const Helpers = require('@beesionllc/commons').Helpers;

class FakeMcpClient {
    constructor() { this.isConnected = false; }
    async connect() { this.isConnected = true; }
    async close() { this.isConnected = false; }
    async listTools() { return { tools: ['read', 'write'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })), nextCursor: null }; }
    async callTool(name) { return { isError: false, content: [{ type: 'text', text: `ok ${name}` }] }; }
    async listResources() { return { resources: [], nextCursor: null }; }
    async listPrompts() { return { prompts: [], nextCursor: null }; }
    async readResource(uri) { return { contents: [{ uri, text: 'ok' }] }; }
    async getPrompt(name) { return { messages: [{ role: 'user', content: { type: 'text', text: name } }] }; }
}

const build = async (strictApiKeys) => {
    const memory = { adapter: 'memory', prefix: `strict-${strictApiKeys}:` };
    const config = {
        security: { apiKeyEncryptionSecret: 'e2e-secret', ...(strictApiKeys === undefined ? {} : { strictApiKeys }) },
        authorization: {
            permissions: [
                { name: 'some', tools: ['crm__read'], resources: ['crm://a'], prompts: ['crm__hi*'] },
                { name: 'llm', models: ['claude-*'] },
                { name: 'all-crm', connections: ['crm'] },
            ],
            roles: [{ name: 'some', permissions: ['some'] }, { name: 'llm', permissions: ['llm'] }, { name: 'crm', permissions: ['all-crm'] }],
        },
        tenants: [{ name: 'ACME', accounts: [{ name: 'main', users: [{ username: 'juan', apikey: 'bz_us_juan' }] }] }],
        persistence: { usecases: Object.fromEntries(['document', 'mcp', 'authorization', 'trace', 'approval', 'conversation', 'exchange', 'exchangeTrace', 'tenant', 'account'].map(k => [k, memory])) },
    };
    const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
    const ai = await new AiGatewayBuilder().build({ factory: gf });
    ai._mcpGateway.addTransport('fake', () => new FakeMcpClient());
    for (const name of ['crm', 'erp']) {
        await ai.mcpAddConnection({ name, transport: 'fake', implements: ['tools'], prefix: `${name}__` });
        for (const x of ['a', 'b']) await ai.mcpSaveResource({ name: `${name}-${x}`, uri: `${name}://${x}`, annotations: { connection: name, enabled: true } });
        for (const x of ['hi', 'bye']) await ai.mcpSavePrompt({ name: `${name}__${x}`, annotations: { connection: name, enabled: true } });
    }
    return { ai, accounts: gf._accountService };
};

describe('security.strictApiKeys', () => {
    let spies, on, off;
    beforeAll(async () => {
        spies = ['log', 'info', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        on = await build(true);
        off = await build(undefined);
    });
    afterAll(() => spies.forEach(s => s.mockRestore()));

    const key = (...roles) => ({ origin: { username: 'juan', roles, credentialId: 'ak_1' } });
    const jwt = (...roles) => ({ origin: { username: 'juan', roles } });
    const uris = async (ai, md) => (await ai.mcpSearchResources({}, md)).resources.map(r => r.uri);
    const prompts = async (ai, md) => (await ai.mcpSearchPrompts({}, md)).prompts.map(p => p.name);
    const tools = async (ai, md) => (await ai.mcpSearchCallableTools({}, md)).tools.map(t => t.name);
    const model = (ai, name, metadata) => ai._orchestrator.llmCallPipeline._stages.find(s => s.name === 'modelAccess').before({ requestedModel: name, metadata });

    test('a key reads only the resources and prompts of its roles, and lists only those', async () => {
        expect(await uris(on.ai, key('some'))).toEqual(['crm://a']);
        expect(await prompts(on.ai, key('some'))).toEqual(['crm__hi']);
        expect((await on.ai.mcpListResources('crm', {}, key('some'))).resources.map(r => r.uri)).toEqual(['crm://a']);
        expect((await on.ai.mcpListPrompts('erp', {}, key('some'))).prompts).toEqual([]);
        expect((await on.ai.mcpSearchTools({}, key('some'))).tools.map(t => t.name)).toEqual(['crm__read']);
        expect((await on.ai.mcpListTools('crm', {}, key('some'))).tools.map(t => t.name)).toEqual(['crm__read']);
        await expect(on.ai.mcpReadResource('crm://a', key('some'))).resolves.toBeDefined();
        await expect(on.ai.mcpReadResource('crm://b', key('some'))).rejects.toMatchObject({ httpStatus: 403, code: 'RESOURCE_FORBIDDEN' });
        await expect(on.ai.mcpGetPrompt('crm__hi', {}, key('some'))).resolves.toBeDefined();
        await expect(on.ai.mcpGetPrompt('crm__bye', {}, key('some'))).rejects.toMatchObject({ httpStatus: 403, code: 'PROMPT_FORBIDDEN' });
    });

    test('the list of a key is paged after filtering', async () => {
        const page = await on.ai.mcpSearchResources({ limit: '1', offset: '1' }, key('crm'));
        expect([page.resources.map(r => r.uri), page.total]).toEqual([['crm://b'], 2]);
    });

    test('granting a connection grants its tools, resources and prompts, and nothing of others', async () => {
        for (const { ai } of [on, off]) {
            for (const caller of [key('crm'), jwt('crm')]) {
                expect(await tools(ai, caller)).toEqual(['crm__read', 'crm__write']);
                expect((await ai.mcpCallTool('crm__write', {}, caller)).content[0].text).toBe('ok write');
                await expect(ai.mcpCallTool('erp__read', {}, caller)).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
            }
        }
        expect(await uris(on.ai, key('crm'))).toEqual(['crm://a', 'crm://b']);
        await expect(on.ai.mcpReadResource('crm://b', key('crm'))).resolves.toBeDefined();
        await expect(on.ai.mcpReadResource('erp://a', key('crm'))).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
        await expect(on.ai.mcpGetPrompt('crm__bye', {}, key('crm'))).resolves.toBeDefined();
        expect(await on.ai.a2aCheckGrant({ role: 'crm', kind: 'tools', name: 'crm__write' })).toMatchObject({ allowed: true, grantedBy: 'crm', reason: 'connection' });
    });

    test('models: a key needs the grant even if no permission lists models; agent turns are the agent\'s choice', async () => {
        await expect(model(on.ai, 'claude-x', key('llm'))).resolves.toBeUndefined();
        await expect(model(on.ai, 'gpt-x', key('llm'))).rejects.toMatchObject({ code: 'MODEL_NOT_ALLOWED' });
        const authz = on.ai._authorizationService;
        const none = jest.spyOn(authz, 'hasModelPermissions').mockResolvedValue(false);
        await expect(model(on.ai, 'claude-x', key('some'))).rejects.toMatchObject({ code: 'MODEL_NOT_ALLOWED' });
        await expect(model(on.ai, 'claude-x', jwt('some'))).resolves.toBeUndefined();
        const stage = on.ai._orchestrator.llmCallPipeline._stages.find(s => s.name === 'modelAccess');
        await expect(stage.before({ route: 'a2a.turn', requestedModel: 'claude-x', metadata: key('some') })).resolves.toBeUndefined();
        none.mockRestore();
    });

    test('a key without roles uses nothing; signed-in users and the option off stay as they were', async () => {
        expect([await tools(on.ai, key()), await uris(on.ai, key()), await prompts(on.ai, key())]).toEqual([[], [], []]);
        for (const [ai, caller] of [[on.ai, jwt()], [off.ai, key()]]) {
            expect(await uris(ai, caller)).toHaveLength(4);
            expect(await prompts(ai, caller)).toHaveLength(4);
            await expect(ai.mcpReadResource('erp://a', caller)).resolves.toBeDefined();
        }
    });

    test('the access report says what is limited, and a strict caller does not change what others see', async () => {
        const { id } = await on.accounts.getByUsername('juan');
        await on.ai.accountSetUserRoles(id, 'juan', ['crm'], jwt());
        const mine = await on.ai.meListAccess({ kind: 'resources' }, key('some'));
        expect(mine).toMatchObject({ enforced: true, total: 1 });
        const user = await on.ai.accountListAccess(id, 'juan', { kind: 'resources' }, jwt());
        expect(user).toMatchObject({ enforced: true, total: 2, items: [{ name: 'crm://a', via: [{ role: 'crm', permission: 'all-crm', grant: 'crm', viaConnection: true }] }, {}] });
        expect((await on.ai.accountListAccess(id, 'juan', { kind: 'tools' }, jwt())).items.map(i => i.name)).toEqual(['crm__read', 'crm__write']);
        expect(await on.ai.meListAccess({ kind: 'resources' }, jwt('some'))).toMatchObject({ enforced: false, total: 4 });
    });

    test('a stored permission with kinds as null breaks nothing', async () => {
        const authz = on.ai._authorizationService;
        authz._grants.clear(); // what the roles granted in the tests before
        const read = jest.spyOn(authz, '_getPermissions').mockImplementation(async names => names.map(name => ({ name, tools: null, resources: null, connections: name === 'some' ? null : ['crm'] })));
        try {
            expect(await on.ai.meListAccess({ kind: 'tools' }, key('some', 'crm'))).toMatchObject({ total: 2 });
            expect(await on.ai.meListAccess({ kind: 'tools' }, key('some'))).toMatchObject({ total: 0 });
            expect(await uris(on.ai, key('some'))).toEqual([]);
            await expect(on.ai.mcpReadResource('crm://a', key('some'))).rejects.toMatchObject({ code: 'RESOURCE_FORBIDDEN' });
        } finally { read.mockRestore(); authz._grants.clear(); }
    });

    test('a value that is not true or false stops the start', () => {
        expect(() => AccessPolicy.strictApiKeys({ security: { strictApiKeys: 'yes' } })).toThrow(/must be true or false/);
        expect(AccessPolicy.strictApiKeys({ security: { strictApiKeys: 'true' } })).toBe(true);
        expect(AccessPolicy.strictApiKeys({})).toBe(false);
    });
});
