// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Cache of read-only MCP tool results (toolCache).
const ToolResultCache = require('./ToolResultCache');
const ToolPolicyEngine = require('./ToolPolicyEngine');
const MemoryResponseCache = require('../../../infraestructure/output/repository/cache/MemoryResponseCache');

const md = (username) => ({ origin: { username, roles: [] } });
const conn = { name: 'crm' };
const flush = () => new Promise(r => setImmediate(r));

function setup(config, extra = {}) {
    const store = new MemoryResponseCache();
    const cache = new ToolResultCache({ store, config, callerDirectory: { resolve: async (u) => ({ tenantId: u.startsWith('a') ? 'acme' : 'beta' }) }, ...extra });
    let calls = 0;
    const invoke = (result = { content: [{ type: 'text', text: 'ok' }] }) => async () => { calls++; return result; };
    return { cache, store, invoke, calls: () => calls };
}

describe('ToolResultCache', () => {
    test('same tool + same args (any key order) + same user → served from the cache; another user → not', async () => {
        const { cache, invoke, calls } = setup({ rules: [{ tools: ['crm__get_*'], ttlSeconds: 60 }] });
        const first = await cache.wrap({ name: 'crm__get_debt', connection: conn, args: { id: 1, full: true }, metadata: md('ana') }, invoke());
        await flush();
        const second = await cache.wrap({ name: 'crm__get_debt', connection: conn, args: { full: true, id: 1 }, metadata: md('ana') }, invoke());
        expect(calls()).toBe(1);
        expect(first._meta).toBeUndefined();
        expect(second._meta.gateway.cache).toBe('hit');
        await cache.wrap({ name: 'crm__get_debt', connection: conn, args: { id: 1, full: true }, metadata: md('bob') }, invoke());
        await cache.wrap({ name: 'crm__get_debt', connection: conn, args: { id: 2 }, metadata: md('ana') }, invoke());
        expect(calls()).toBe(3);
    });

    test('scope tenant shares within a Tenant only; global for everyone; no identity → never cached', async () => {
        const { cache, invoke, calls } = setup({ rules: [{ tools: ['catalog__*'], scope: 'tenant' }, { tools: ['weather__*'], scope: 'global' }] });
        await cache.wrap({ name: 'catalog__list', connection: conn, args: {}, metadata: md('ana') }, invoke()); await flush();
        await cache.wrap({ name: 'catalog__list', connection: conn, args: {}, metadata: md('alberto') }, invoke()); // same Tenant acme
        await cache.wrap({ name: 'catalog__list', connection: conn, args: {}, metadata: md('bob') }, invoke());     // Tenant beta
        expect(calls()).toBe(2);
        await cache.wrap({ name: 'weather__today', connection: conn, args: {}, metadata: md('ana') }, invoke()); await flush();
        await cache.wrap({ name: 'weather__today', connection: conn, args: {}, metadata: md('bob') }, invoke());
        expect(calls()).toBe(3);
        await cache.wrap({ name: 'catalog__list', connection: conn, args: {}, metadata: {} }, invoke()); await flush();
        await cache.wrap({ name: 'catalog__list', connection: conn, args: {}, metadata: {} }, invoke());
        expect(calls()).toBe(5);
    });

    test('never cached: errors, write tools, too large; propagateAuth forces per user; last rule decides, ttl 0 = off', async () => {
        const policies = new ToolPolicyEngine({ rules: [{ tools: ['crm__set_*'], sideEffect: 'write' }] });
        const { cache, invoke, calls } = setup({ rules: [{ tools: ['crm__*'], scope: 'global' }, { tools: ['crm__get_secret'], ttlSeconds: 0 }], maxEntryBytes: 200 }, { toolPolicies: policies });
        const twice = async (name, result, metadata = md('ana'), connection = conn) => {
            await cache.wrap({ name, connection, args: {}, metadata }, invoke(result)); await flush();
            await cache.wrap({ name, connection, args: {}, metadata }, invoke(result));
        };
        await twice('crm__get_x', { isError: true, content: [] });
        await twice('crm__set_x', { content: [] });
        await twice('crm__get_big', { content: [{ type: 'text', text: 'x'.repeat(500) }] });
        await twice('crm__get_secret', { content: [] });
        expect(calls()).toBe(8);
        expect(cache.ruleFor('crm__get_x', { name: 'crm', propagateAuth: true }).scope).toBe('user');
        expect(cache.ruleFor('other__x', conn)).toBeNull();
    });

    test('validation and a store that fails is a miss', async () => {
        expect(() => ToolResultCache.normalize({ rules: [{ scope: 'world' }] })).toThrow(/scope/);
        expect(() => ToolResultCache.normalize({ rules: [{ ttlSeconds: -1 }] })).toThrow(/ttlSeconds/);
        const cache = new ToolResultCache({ store: { get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } }, config: { rules: [{ scope: 'global' }] } });
        const r = await cache.wrap({ name: 't', connection: conn, args: {}, metadata: {} }, async () => ({ content: [] }));
        expect(r).toEqual({ content: [] });
    });

    test('applied by McpGateway.callTool after validation, before the MCP server', async () => {
        const McpGateway = require('../McpGateway');
        const tool = { name: 'crm__get_debt', inputSchema: { type: 'object', properties: { id: { type: 'number' } } }, annotations: { connection: 'crm', enabled: true } };
        const gw = new McpGateway({ get: jest.fn() }, { getTool: jest.fn(async () => tool) }, {});
        gw.setAccessPolicy(false);
        gw.setToolCache(new ToolResultCache({ store: new MemoryResponseCache(), config: { rules: [{ tools: ['crm__get_*'] }] } }));
        gw.getConnection = jest.fn(async () => ({ name: 'crm', transport: 'http' }));
        gw._client = jest.fn(async () => ({}));
        gw._invokeTool = jest.fn(async () => ({ content: [{ type: 'text', text: '{"balance":1}' }] }));
        await gw.callTool('crm__get_debt', { id: 7 }, md('ana'));
        await flush();
        const again = await gw.callTool('crm__get_debt', { id: 7 }, md('ana'));
        expect(gw._invokeTool).toHaveBeenCalledTimes(1);
        expect(again._meta.gateway.cache).toBe('hit');
        await expect(gw.callTool('crm__get_debt', { id: 'x' }, md('ana'))).rejects.toThrow(/Invalid arguments/);
    });
});
