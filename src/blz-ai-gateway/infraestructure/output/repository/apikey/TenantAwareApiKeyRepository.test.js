// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TenantAwareApiKeyRepository = require('./TenantAwareApiKeyRepository');

function fakeAccountService(overrides = {}) {
    return { getByUsername: jest.fn(), ...overrides };
}

function fakeTenantService(overrides = {}) {
    return { getLlm: jest.fn(), ...overrides };
}

describe('TenantAwareApiKeyRepository', () => {
    test('resolves the API key from the tenant of the user\'s account', async () => {
        const accountService = fakeAccountService({
            getByUsername: jest.fn(async () => ({ id: 'a1', tenantId: 't1' })),
        });
        const tenantService = fakeTenantService({ getLlm: jest.fn(async () => 'sk-tenant-key') });
        const repo = new TenantAwareApiKeyRepository({ accountService, tenantService });

        const key = await repo.getApiKey('alice', 'Claude');

        expect(key).toBe('sk-tenant-key');
        expect(tenantService.getLlm).toHaveBeenCalledWith('t1', 'Claude');
    });

    test('throws when the user has no account', async () => {
        const accountService = fakeAccountService({ getByUsername: jest.fn(async () => null) });
        const tenantService = fakeTenantService();
        const repo = new TenantAwareApiKeyRepository({ accountService, tenantService });

        await expect(repo.getApiKey('bob', 'Claude')).rejects.toThrow('No account found for user "bob"');
    });

    test('throws when the tenant has no key for the adapter', async () => {
        const accountService = fakeAccountService({
            getByUsername: jest.fn(async () => ({ id: 'a1', tenantId: 't1' })),
        });
        const tenantService = fakeTenantService({ getLlm: jest.fn(async () => null) });
        const repo = new TenantAwareApiKeyRepository({ accountService, tenantService });

        await expect(repo.getApiKey('alice', 'OpenAI')).rejects.toThrow(
            'No API key found for adapter "OpenAI" and user "alice"'
        );
    });

    test('setApiKey is intentionally unsupported', () => {
        const repo = new TenantAwareApiKeyRepository({ accountService: fakeAccountService(), tenantService: fakeTenantService() });
        expect(() => repo.setApiKey()).toThrow(/use TenantService.setLlm instead/);
    });
});
