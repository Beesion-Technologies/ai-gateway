// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TenantDomainResolver = require('./TenantDomainResolver');

function fakeAccountService(overrides = {}) {
    return { getByUsername: jest.fn(), ...overrides };
}

function fakeTenantService(overrides = {}) {
    return { get: jest.fn(), ...overrides };
}

describe('TenantDomainResolver', () => {
    test('returns null when accountService/tenantService are not configured', async () => {
        const resolver = new TenantDomainResolver({});
        expect(await resolver.resolveDomains('jdoe')).toBeNull();
    });

    test('returns null when no username is given', async () => {
        const resolver = new TenantDomainResolver({ accountService: fakeAccountService(), tenantService: fakeTenantService() });
        expect(await resolver.resolveDomains()).toBeNull();
    });

    test('returns null when the username has no Account', async () => {
        const accountService = fakeAccountService({ getByUsername: jest.fn(async () => null) });
        const resolver = new TenantDomainResolver({ accountService, tenantService: fakeTenantService() });
        expect(await resolver.resolveDomains('ghost')).toBeNull();
    });

    test('returns null when the Tenant has no domains configured', async () => {
        const accountService = fakeAccountService({ getByUsername: jest.fn(async () => ({ id: 'a1', tenantId: 't1' })) });
        const tenantService = fakeTenantService({ get: jest.fn(async () => ({ id: 't1', domains: [] })) });
        const resolver = new TenantDomainResolver({ accountService, tenantService });
        expect(await resolver.resolveDomains('jdoe')).toBeNull();
    });

    test('returns the Tenant.domains array when set', async () => {
        const accountService = fakeAccountService({ getByUsername: jest.fn(async () => ({ id: 'a1', tenantId: 't1' })) });
        const tenantService = fakeTenantService({ get: jest.fn(async () => ({ id: 't1', domains: ['finance', 'hr'] })) });
        const resolver = new TenantDomainResolver({ accountService, tenantService });

        expect(await resolver.resolveDomains('jdoe')).toEqual(['finance', 'hr']);
        expect(accountService.getByUsername).toHaveBeenCalledWith('jdoe');
        expect(tenantService.get).toHaveBeenCalledWith('t1');
    });

    test('fails open (returns null) when the Account references a Tenant that no longer exists', async () => {
        const accountService = fakeAccountService({ getByUsername: jest.fn(async () => ({ id: 'a1', tenantId: 'ghost-tenant' })) });
        const tenantService = fakeTenantService({ get: jest.fn(async () => { throw new Error('tenant with id ghost-tenant not found'); }) });
        const resolver = new TenantDomainResolver({ accountService, tenantService });

        expect(await resolver.resolveDomains('jdoe')).toBeNull();
    });
});
