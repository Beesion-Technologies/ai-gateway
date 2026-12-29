// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const UsageService = require('./UsageService');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');
const AiGatewayDispatcher = require('../../../infraestructure/input/aiGateway/AiGatewayDispatcher');

const accounts = { ana: { id: 'a1', tenantId: 'acme' }, beto: { id: 'a2', tenantId: 'acme' }, carla: { id: 'a3', tenantId: 'globex' }, solo: null };

async function setup() {
    const repository = new MemoryUsageRepository();
    const service = new UsageService({ repository, flushMs: 0, adminRoles: ['gw-admin'], tenantAdminRoles: ['tenant-admin'],
        accountService: { getByUsername: async (u) => accounts[u] ?? null } });
    const base = { route: 'llm.call', status: 'ok', inputTokens: 10, outputTokens: 5, model: 'm', timestamp: new Date().toISOString() };
    await repository.append([
        { ...base, id: 'r1', username: 'ana', tenantId: 'acme' },
        { ...base, id: 'r2', username: 'beto', tenantId: 'acme' },
        { ...base, id: 'r3', username: 'carla', tenantId: 'globex' },
    ]);
    return service;
}
const md = (username, roles = []) => ({ origin: { username, roles } });
const ids = (page) => page.records.map(r => r.id).sort();

describe('Usage visibility for tenant admins (security.usageTenantAdminRoles)', () => {
    test('a tenant admin sees their Tenant only; a plain user their own; a gateway admin everything', async () => {
        const service = await setup();
        expect(ids(await service.list({}, md('ana', ['tenant-admin'])))).toEqual(['r1', 'r2']);
        expect(ids(await service.list({ tenantId: 'globex' }, md('ana', ['tenant-admin'])))).toEqual(['r1', 'r2']); // can't widen it
        expect(ids(await service.list({}, md('ana')))).toEqual(['r1']);
        expect(ids(await service.list({}, md('x', ['gw-admin'])))).toEqual(['r1', 'r2', 'r3']);
        expect(ids(await service.list({}, md('solo', ['tenant-admin'])))).toEqual([]); // no Tenant → own records only
    });

    test('get: a colleague\'s record yes, another Tenant\'s is "not found"; summaries scoped the same way', async () => {
        const service = await setup();
        await expect(service.get('r2', md('ana', ['tenant-admin']))).resolves.toMatchObject({ id: 'r2' });
        await expect(service.get('r3', md('ana', ['tenant-admin']))).rejects.toMatchObject({ httpStatus: 404 });
        await expect(service.get('r2', md('ana'))).rejects.toMatchObject({ httpStatus: 404 });
        const summary = await service.summary({ groupBy: 'username' }, md('beto', ['tenant-admin']));
        expect(summary.rows.map(r => r.username).sort()).toEqual(['ana', 'beto']);
    });
});

describe('RPC coverage of the administration API', () => {
    test('every new method reaches the facade with its params', async () => {
        const calls = [];
        const ai = new Proxy({}, { get: (_t, name) => (name === 'health' ? { live: () => ({ status: 'ok' }), ready: async () => ({ status: 'ok' }) } : (...args) => { calls.push([name, args.slice(0, -1)]); return {}; }) });
        const d = new AiGatewayDispatcher(ai);
        const run = (method, params) => d.handle({ id: 1, method, params }, md('ana'));
        await run('admin.capabilities', {});
        await run('admin.config.set', { section: 'cache', value: { rules: [] } });
        await run('tenant.network.set', { tenantId: 't', allowedCidrs: ['10.0.0.0/8'] });
        await run('account.apikeys.rotate', { accountId: 'a', username: 'u', keyId: 'k', graceSeconds: 60 });
        await run('me.apikeys.create', { name: 'ci' });
        const ready = await run('gateway.health.ready', {});
        expect(calls.map(c => c[0])).toEqual(['adminCapabilities', 'runtimeConfigSet', 'tenantSetNetwork', 'accountRotateApiKey', 'meCreateApiKey']);
        expect(calls[1][1].slice(0, 2)).toEqual(['cache', { rules: [] }]); // + metadata, { expectedVersion }
        expect(calls[2][1]).toEqual(['t', { allowedCidrs: ['10.0.0.0/8'] }]);
        expect(JSON.stringify(ready)).toContain('ok');
    });
});
