// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { seedTenants } = require('./TenantSeeder');

function fakeTenantService(overrides = {}) {
    const tenants = [];
    return {
        _tenants: tenants,
        list: jest.fn(async () => tenants),
        create: jest.fn(async (name) => {
            const tenant = { id: `t-${name}`, name };
            tenants.push(tenant);
            return tenant;
        }),
        listLlms: jest.fn(async () => []),
        setLlm: jest.fn(),
        setLlmEnabled: jest.fn(),
        markLlmDisabled: jest.fn(),
        ...overrides
    };
}

function fakeAccountService(overrides = {}) {
    const accounts = [];
    return {
        _accounts: accounts,
        listByTenant: jest.fn(async (tenantId) => accounts.filter(a => a.tenantId === tenantId)),
        create: jest.fn(async (tenantId, name) => {
            const account = { id: `a-${name}`, tenantId, name };
            accounts.push(account);
            return account;
        }),
        addUser: jest.fn(),
        ...overrides
    };
}

describe('seedTenants', () => {
    test('does nothing when config.tenants is empty/absent', async () => {
        const tenantService = fakeTenantService();
        const accountService = fakeAccountService();

        await seedTenants(undefined, tenantService, accountService);
        await seedTenants([], tenantService, accountService);

        expect(tenantService.create).not.toHaveBeenCalled();
        expect(accountService.create).not.toHaveBeenCalled();
    });

    test('creates tenant, tenant key, account and users', async () => {
        const tenantService = fakeTenantService();
        const accountService = fakeAccountService();

        await seedTenants([{
            name: 'acme',
            llms: [{ name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' }],
            accounts: [{ name: 'account1', users: [{ username: 'rarredondo', apikey: 'sk-user' }] }],
        }], tenantService, accountService);

        expect(tenantService.create).toHaveBeenCalledWith('acme');
        expect(tenantService.setLlm).toHaveBeenCalledWith('t-acme', 'Claude', 'sk-claude', null);
        expect(accountService.create).toHaveBeenCalledWith('t-acme', 'account1');
        expect(accountService.addUser).toHaveBeenCalledWith('a-account1', 'rarredondo', 'sk-user');
    });

    test('passes the informational plan label through to the tenant setLlm', async () => {
        const tenantService = fakeTenantService();

        await seedTenants([{
            name: 'acme',
            llms: [{ name: 'Groq', agent: 'Groq', apiKey: 'sk-groq', plan: 'free' }],
        }], tenantService, fakeAccountService());

        expect(tenantService.setLlm).toHaveBeenCalledWith('t-acme', 'Groq', 'sk-groq', 'free');
    });

    test('a leftover accounts[].llms is ignored with a warning — accounts use their tenant keys', async () => {
        const tenantService = fakeTenantService();
        const accountService = fakeAccountService();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        await seedTenants([{
            name: 'acme',
            llms: [{ name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' }],
            accounts: [{ name: 'account1', llms: ['Claude'] }],
        }], tenantService, accountService);

        expect(tenantService.setLlm).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('account "account1": llms ignored'));
        warnSpy.mockRestore();
    });

    test('keeps an LLM disabled by hand disabled when re-applying its key', async () => {
        const tenantService = fakeTenantService({
            listLlms: jest.fn(async () => [
                { adapterId: 'Claude', status: 'disabled', errorMessage: null },          // by hand (UI)
                { adapterId: 'OpenAI', status: 'disabled', errorMessage: 'bad seed' },    // failed seed
            ]),
        });

        await seedTenants([{
            name: 'acme',
            llms: [{ agent: 'Claude', apiKey: 'sk-claude' }, { agent: 'OpenAI', apiKey: 'sk-openai' }],
        }], tenantService, fakeAccountService());

        expect(tenantService.setLlm).toHaveBeenCalledTimes(2);
        expect(tenantService.setLlmEnabled).toHaveBeenCalledTimes(1);
        expect(tenantService.setLlmEnabled).toHaveBeenCalledWith('t-acme', 'Claude', false);
    });

    test('adds a user without an apikey — apikey is optional, only needed for the non-JWT endpoints', async () => {
        const tenantService = fakeTenantService();
        const accountService = fakeAccountService();

        await seedTenants([{
            name: 'acme',
            accounts: [{ name: 'account1', users: [{ username: 'jdoe' }] }],
        }], tenantService, accountService);

        expect(accountService.addUser).toHaveBeenCalledWith('a-account1', 'jdoe', undefined);
    });

    test('throws when an account user entry is missing username', async () => {
        await expect(seedTenants([{
            name: 'acme',
            llms: [{ name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' }],
            accounts: [{ name: 'account1', users: [{ apikey: 'sk-user' }] }],
        }], fakeTenantService(), fakeAccountService())).rejects.toThrow(/user entry requires username/);
    });

    test('is idempotent — re-running does not duplicate tenants/accounts', async () => {
        const tenantService = fakeTenantService();
        const accountService = fakeAccountService();
        const cfg = [{
            name: 'acme',
            llms: [{ name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' }],
            accounts: [{ name: 'account1', users: [{ username: 'rarredondo', apikey: 'sk-user' }] }],
        }];

        await seedTenants(cfg, tenantService, accountService);
        await seedTenants(cfg, tenantService, accountService);

        expect(tenantService.create).toHaveBeenCalledTimes(1);
        expect(accountService.create).toHaveBeenCalledTimes(1);
        // llms/users are re-applied every run
        expect(tenantService.setLlm).toHaveBeenCalledTimes(2);
        expect(accountService.addUser).toHaveBeenCalledTimes(2);
    });

    test('a tenant llm missing agent/apiKey is logged and marked disabled — build is not aborted, other llms still seed', async () => {
        const tenantService = fakeTenantService();
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await seedTenants([{
            name: 'acme',
            llms: [
                { name: 'Groq', agent: 'Groq' }, // missing apiKey
                { name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' },
            ],
        }], tenantService, fakeAccountService());

        expect(tenantService.setLlm).toHaveBeenCalledWith('t-acme', 'Claude', 'sk-claude', null);
        expect(tenantService.setLlm).not.toHaveBeenCalledWith('t-acme', 'Groq', expect.anything(), expect.anything());
        expect(tenantService.markLlmDisabled).toHaveBeenCalledWith('t-acme', 'Groq', 'requires agent and apiKey', null);
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('tenant "acme" llm "Groq" disabled: requires agent and apiKey'));

        errorSpy.mockRestore();
    });

    test('reuses an already-existing tenant/account by name instead of duplicating', async () => {
        const tenantService = fakeTenantService();
        tenantService._tenants.push({ id: 't-acme', name: 'acme' });
        const accountService = fakeAccountService();
        accountService._accounts.push({ id: 'a-account1', tenantId: 't-acme', name: 'account1' });

        await seedTenants([{
            name: 'acme',
            llms: [{ name: 'Claude', agent: 'Claude', apiKey: 'sk-claude' }],
            accounts: [{ name: 'account1' }],
        }], tenantService, accountService);

        expect(tenantService.create).not.toHaveBeenCalled();
        expect(accountService.create).not.toHaveBeenCalled();
        expect(tenantService.setLlm).toHaveBeenCalledWith('t-acme', 'Claude', 'sk-claude', null);
    });
});

describe('seedTenantDataProtection', () => {
    const { seedTenantDataProtection } = require('./TenantSeeder');
    test('assigns tenants[].dataProtection to seeded Tenants; a failing one is logged, not fatal', async () => {
        const tenantService = { list: async () => [{ id: 't1', name: 'acme' }, { id: 't2', name: 'beta' }] };
        const assignTenant = jest.fn(async (id, ref) => { if (id === 't2') throw new Error('fails its tests'); return ref; });
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        await seedTenantDataProtection([
            { name: 'acme', dataProtection: 'empresa-x-brasil@1.5.2' },
            { name: 'beta', dataProtection: 'empresa-x-brasil@1.6.0' },
            { name: 'gamma' },
        ], tenantService, { assignTenant });
        expect(assignTenant.mock.calls.map(c => [c[0], c[1], c[3]])).toEqual([
            ['t1', 'empresa-x-brasil@1.5.2', { authorize: false }],
            ['t2', 'empresa-x-brasil@1.6.0', { authorize: false }],
        ]);
        expect(err).toHaveBeenCalledWith(expect.stringContaining('"beta" dataProtection "empresa-x-brasil@1.6.0" not applied: fails its tests'));
        err.mockRestore();
    });
});
