// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuthorizationService = require('../AuthorizationService');
const { ModelAccessStage, ExternalAuthorization } = require('./ModelAccess');

function memoryAuthorization() {
    // Minimal in-memory repository with the AuthorizationRepository contract.
    const perms = new Map();
    const roles = new Map();
    const repo = {
        getPermission: async (n) => perms.get(n) ?? null, listPermissions: async () => [...perms.values()], existsPermission: async (n) => perms.has(n),
        savePermission: async (p) => { perms.set(p.name, structuredClone(p)); }, deletePermission: async (n) => perms.delete(n), searchPermissions: async () => [...perms.values()],
        getRole: async (n) => roles.get(n) ?? null, listRoles: async () => [...roles.values()], existsRole: async (n) => roles.has(n),
        saveRole: async (r) => { roles.set(r.name, structuredClone(r)); }, deleteRole: async (n) => roles.delete(n), searchRoles: async () => [...roles.values()],
    };
    return new AuthorizationService(repo);
}

const ctxOf = (model, roles, route = 'llm.call') => ({ route, requestedModel: model, metadata: { origin: { username: 'ana', roles } } });

describe('Model RBAC', () => {
    test('without any model permission every model stays open (existing deployments unchanged)', async () => {
        const service = memoryAuthorization();
        await service.load({ permissions: [{ name: 'p', tools: ['crm__*'] }], roles: [{ name: 'analyst', permissions: ['p'] }] });
        expect(await service.isModelAllowed('claude-opus-4-6', ['analyst'])).toBe(true);
        expect(await service.isModelAllowed('anything', [])).toBe(true);
    });

    test('once a permission grants models: deny by default, patterns and role inheritance', async () => {
        const service = memoryAuthorization();
        await service.load({
            permissions: [{ name: 'cheap-models', models: ['gpt-4o-mini', 'claude-haiku-*'] }, { name: 'all-claude', models: ['claude-*'] }],
            roles: [{ name: 'analyst', permissions: ['cheap-models'] }, { name: 'lead', extends: ['analyst'], permissions: ['all-claude'] }],
        });
        expect(await service.isModelAllowed('claude-haiku-4-5', ['analyst'])).toBe(true);
        expect(await service.isModelAllowed('claude-opus-4-6', ['analyst'])).toBe(false);
        expect(await service.isModelAllowed('claude-opus-4-6', ['lead'])).toBe(true);
        expect(await service.isModelAllowed('gpt-4o-mini', ['lead'])).toBe(true); // inherited
        expect(await service.isModelAllowed('gpt-4o-mini', ['nobody'])).toBe(false);
        expect((await service.resolveGrants(['lead'])).models).toEqual(new Set(['gpt-4o-mini', 'claude-haiku-*', 'claude-*']));
    });

    test('the stage: 403 MODEL_NOT_ALLOWED on the requested model; agent turns are not checked', async () => {
        const service = memoryAuthorization();
        await service.load({ permissions: [{ name: 'cheap', models: ['gpt-4o-mini'] }], roles: [{ name: 'analyst', permissions: ['cheap'] }] });
        const stage = new ModelAccessStage({ authorizationService: service });
        await expect(stage.before(ctxOf('gpt-4o-mini', ['analyst']))).resolves.toBeUndefined();
        await expect(stage.before(ctxOf('gpt-4o', ['analyst']))).rejects.toMatchObject({ httpStatus: 403, code: 'MODEL_NOT_ALLOWED' });
        await expect(stage.before(ctxOf('gpt-4o', ['analyst'], 'a2a.turn'))).resolves.toBeUndefined();
    });
});

describe('ExternalAuthorization (auth.adapter, D8)', () => {
    test('only with enforce: true; both must allow (AND); a failing adapter denies', async () => {
        const isAllowed = jest.fn(async ({ action, resource, identity }) => !(action === 'llm.call' && resource === 'gpt-4o') && identity.roles.includes('analyst'));
        const off = new ExternalAuthorization({ isAllowed }, { enforce: false });
        await expect(off.require('llm.call', 'gpt-4o', { origin: { roles: ['analyst'] } }, 'X')).resolves.toBeUndefined();
        expect(isAllowed).not.toHaveBeenCalled();

        const on = new ExternalAuthorization({ isAllowed }, { enforce: true });
        await expect(on.require('llm.call', 'gpt-4o-mini', { origin: { username: 'ana', roles: ['analyst'] } }, 'X')).resolves.toBeUndefined();
        expect(isAllowed).toHaveBeenCalledWith({ identity: { sub: 'ana', roles: ['analyst'], claims: {} }, action: 'llm.call', resource: 'gpt-4o-mini' });
        await expect(on.require('llm.call', 'gpt-4o', { origin: { roles: ['analyst'] } }, 'MODEL_NOT_ALLOWED')).rejects.toMatchObject({ httpStatus: 403, code: 'MODEL_NOT_ALLOWED' });
        const broken = new ExternalAuthorization({ isAllowed: async () => { throw new Error('down'); } }, { enforce: true });
        await expect(broken.require('tool.call', 't', {}, 'TOOL_FORBIDDEN')).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
    });

    test('the stage consults it after model RBAC', async () => {
        const external = new ExternalAuthorization({ isAllowed: async ({ resource }) => resource !== 'blocked-model' }, { enforce: true });
        const stage = new ModelAccessStage({ authorizationService: memoryAuthorization(), external });
        await expect(stage.before(ctxOf('ok-model', []))).resolves.toBeUndefined();
        await expect(stage.before(ctxOf('blocked-model', []))).rejects.toMatchObject({ code: 'MODEL_NOT_ALLOWED' });
    });
});

describe('Model RBAC when the authorization store is unreachable', () => {
    test('never known → not applied (LLM calls keep working); known → still enforced (fails closed)', async () => {
        const down = { listPermissions: async () => { throw new Error('mongo down'); }, getRole: async () => { throw new Error('mongo down'); } };
        const service = new AuthorizationService(down);
        expect(await service.isModelAllowed('m', ['analyst'])).toBe(true);

        const flaky = memoryAuthorization();
        await flaky.load({ permissions: [{ name: 'p', models: ['gpt-4o-mini'] }], roles: [{ name: 'analyst', permissions: ['p'] }] });
        expect(await flaky.hasModelPermissions()).toBe(true);
        flaky._modelPermsCache = null;
        flaky._authorizationRepository.listPermissions = async () => { throw new Error('mongo down'); };
        flaky._authorizationRepository.getRole = async () => { throw new Error('mongo down'); };
        await expect(flaky.isModelAllowed('gpt-4o', ['analyst'])).rejects.toThrow('mongo down');
    });
});
