// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecureDataPolicyService = require('./SecureDataPolicyService');
const SecureDataConfigurationService = require('./SecureDataConfigurationService');
const TenantService = require('./TenantService');
const TenantResolver = require('../helper/TenantResolver');
const MemoryDocumentRepository = require('../../infraestructure/output/repository/document/MemoryDocumentRepository');
const MemoryTenantRepository = require('../../infraestructure/output/repository/tenant/MemoryTenantRepository');
const DocumentSecureDataPolicyRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataPolicyRepository');
const DocumentSecureDataConfigurationRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataConfigurationRepository');
const DocumentSecureDataPolicyVersionRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataPolicyVersionRepository');
const DocumentSecureDataTestRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataTestRepository');

const policy = (marker = 'a', extra = {}) => ({ filters: [{ name: 'regex', type: 'regex' }], rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }] }, marker, ...extra });
const runtimeBuilder = (cfg) => {
    if (cfg.invalid) throw new Error('[SecurityPolicy] Invalid security.dataProtection: bad rule');
    return cfg.enabled === false ? null : { policy: cfg };
};
// Tests named "FAIL<marker>" fail on the policy with that marker — or everywhere while `broken` is set.
const env = { broken: false };
const selfTestRunner = async (runtime, tests) => {
    const all = [...(runtime?.policy?.tests ?? []), ...tests];
    const fails = (t) => env.broken || t.name === `FAIL${runtime?.policy?.marker}`;
    const results = all.map(t => ({ name: t.name, passed: !fails(t), failures: fails(t) ? ['falla'] : [] }));
    const passed = results.filter(r => r.passed).length;
    return { status: !results.length ? 'none' : passed === results.length ? 'passed' : 'failed', ranAt: 't', total: results.length, passed, failed: results.length - passed, results };
};

/** A gateway's worth of Secure Data persistence — share `stores` between builds to simulate replicas / restarts. */
function stores() {
    return { defaults: new MemoryDocumentRepository(), configurations: new MemoryDocumentRepository(), versions: new MemoryDocumentRepository(), tests: new MemoryDocumentRepository(), tenants: new MemoryTenantRepository() };
}

async function build({ shared = stores(), configPolicy = null, adminRoles = null, refreshMs = 30000, accounts = {} } = {}) {
    let now = 1_000_000;
    const configurations = new SecureDataConfigurationService({
        configurations: new DocumentSecureDataConfigurationRepository(shared.configurations),
        versions: new DocumentSecureDataPolicyVersionRepository(shared.versions),
        tests: new DocumentSecureDataTestRepository(shared.tests),
        runtimeBuilder, selfTestRunner, adminRoles,
    });
    const tenantService = new TenantService(shared.tenants, null);
    const accountService = { getByUsername: async (u) => accounts[u] ?? null };
    const service = new SecureDataPolicyService({
        repository: new DocumentSecureDataPolicyRepository(shared.defaults), configurations, runtimeBuilder, selfTestRunner,
        tenantResolver: new TenantResolver({ accountService, tenantService }), tenantService, configPolicy, refreshMs, adminRoles, now: () => now,
    });
    await service.init();
    return { service, configurations, tenantService, shared, tick: (ms) => { now += ms; } };
}
const md = { origin: { username: 'ana', roles: ['admin'] } };
const as = (username) => ({ origin: { username } });

describe('SecureDataPolicyService', () => {
    let spies;
    beforeEach(() => {
        env.broken = false;
        spies = ['info', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
    });
    afterEach(() => spies.forEach(s => s.mockRestore()));

    describe('config', () => {
        test('nothing configured → protection off', async () => {
            const { service } = await build();
            expect(await service.resolve()).toBeNull();
            expect(await service.get()).toMatchObject({ source: 'none', enabled: false, configuration: null });
        });

        test('former single policy → configuration default, 1.0.0; its tests become cases ^1.0.0', async () => {
            const { service, configurations } = await build({ configPolicy: { ...policy('a'), tests: [{ name: 'caso', text: 'x' }] } });
            expect(await service.get()).toMatchObject({ source: 'config', enabled: true, configuration: 'default', version: '1.0.0', policy: policy('a') });
            expect((await service.resolve()).ref).toEqual({ configuration: 'default', version: '1.0.0' });
            expect(await configurations.listTests('default')).toEqual([expect.objectContaining({ name: 'caso', versions: '^1.0.0', source: 'config' })]);
        });

        test('editing the former single policy in config publishes the next version on restart', async () => {
            const shared = stores();
            await build({ shared, configPolicy: policy('a') });
            const again = await build({ shared, configPolicy: policy('a') });
            expect((await again.service.get()).version).toBe('1.0.0'); // unchanged config → same version
            const edited = await build({ shared, configPolicy: policy('b') });
            expect(await edited.service.get()).toMatchObject({ configuration: 'default', version: '1.1.0', policy: policy('b') });
        });

        test('new format: configurations with versions + the default', async () => {
            const configPolicy = {
                default: 'empresa-y-argentina@1.1.0',
                configurations: {
                    'empresa-y-argentina': { description: 'Argentina', versions: { '1.0.0': policy('a'), '1.1.0': policy('b') }, tests: [{ name: 'caso', versions: '^1.0.0', text: 'x' }] },
                    'empresa-x-brasil': { versions: { '1.5.2': policy('c') } },
                },
            };
            const { service, configurations } = await build({ configPolicy });
            expect(await service.get()).toMatchObject({ source: 'config', configuration: 'empresa-y-argentina', version: '1.1.0', policy: policy('b') });
            expect((await configurations.listConfigurations()).map(c => [c.name, c.latestVersion, c.description])).toEqual([['empresa-x-brasil', '1.5.2', null], ['empresa-y-argentina', '1.1.0', 'Argentina']]);
        });

        test('an invalid policy in config keeps the gateway from starting', async () => {
            await expect(build({ configPolicy: { ...policy(), invalid: true } })).rejects.toMatchObject({ httpStatus: 400 });
        });

        test('migrates the single policy saved through the API before versions existed', async () => {
            const shared = stores();
            await shared.defaults.save({ name: 'secure-data-policy:global', policy: JSON.stringify({ ...policy('m'), tests: [{ name: 'guardado', text: 'x' }] }), version: 4, updatedAt: 't', updatedBy: 'ana' });
            const { service, configurations } = await build({ shared, configPolicy: { ...policy('a'), tests: [{ name: 'FAILm', text: 'x' }] } });
            // Its own configuration: it keeps exactly its own tests (pinned), the config's cases (which fail on it) don't apply.
            expect(await service.get()).toMatchObject({ source: 'api', configuration: 'default-api', version: '1.0.0', policy: { ...policy('m'), tests: [{ name: 'guardado', text: 'x' }] } });
            expect((await service.get()).selfTest.status).toBe('passed');
            expect((await configurations.getVersion('default-api', '1.0.0')).notes).toContain('migrated');
            expect(await configurations.listTests('default-api')).toEqual([]);
            const restarted = await build({ shared, configPolicy: policy('a') });
            expect(await restarted.service.get()).toMatchObject({ configuration: 'default-api', version: '1.0.0' }); // only once
        });
    });

    describe('which version applies to a call', () => {
        async function twoTenants() {
            const accounts = {};
            const ctx = await build({ configPolicy: { default: 'base@1.0.0', configurations: { base: { versions: { '1.0.0': policy('d') } } } }, accounts });
            const { service, configurations, tenantService } = ctx;
            await configurations.publishPolicy('empresa-x-brasil', policy('x'), { version: '1.5.2' }, md);
            await configurations.publishPolicy('empresa-x-brasil', policy('x2'), { version: '1.5.3' }, md);
            const acme = await tenantService.create('ACME');
            const beta = await tenantService.create('Beta');
            accounts.juan = { tenantId: acme.id };
            accounts.maria = { tenantId: beta.id };
            await service.assignTenant(acme.id, 'empresa-x-brasil@1.5.2', md);
            return { ...ctx, acme, beta };
        }

        test('the Tenant’s version; the default for no Tenant / no assignment; the client never chooses', async () => {
            const { service } = await twoTenants();
            expect((await service.resolve(as('juan'))).ref).toEqual({ configuration: 'empresa-x-brasil', version: '1.5.2' });
            expect((await service.resolve(as('maria'))).ref).toEqual({ configuration: 'base', version: '1.0.0' });   // Tenant without one
            expect((await service.resolve(as('nadie'))).ref).toEqual({ configuration: 'base', version: '1.0.0' });   // no Account
            expect((await service.resolve({})).ref).toEqual({ configuration: 'base', version: '1.0.0' });            // no user
            expect((await service.resolve({ ...as('juan'), dataProtection: 'base@1.0.0' })).ref.configuration).toBe('empresa-x-brasil');
        });

        test('a task keeps the version it started with', async () => {
            const { service, acme } = await twoTenants();
            await service.assignTenant(acme.id, 'empresa-x-brasil@1.5.3', md);
            expect((await service.resolve(as('juan'), { ref: { configuration: 'empresa-x-brasil', version: '1.5.2' } })).ref.version).toBe('1.5.2');
            expect((await service.resolve(as('juan'))).ref.version).toBe('1.5.3');
        });

        test('publishing never changes what a Tenant uses', async () => {
            const { service, configurations } = await twoTenants();
            await configurations.publishPolicy('empresa-x-brasil', policy('x3'), { version: '1.6.0' }, md);
            expect((await service.resolve(as('juan'))).ref.version).toBe('1.5.2');
        });

        test('assigning a version that fails its tests, or a retired one → 409, the assignment stays', async () => {
            const { service, configurations, acme } = await twoTenants();
            await configurations.publishPolicy('empresa-x-brasil', policy('bad', { tests: [{ name: 'FAILbad', text: 'x' }] }), { version: '1.7.0' }, md);
            await expect(service.assignTenant(acme.id, 'empresa-x-brasil@1.7.0', md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TESTS_FAILING' });
            await configurations.retire('empresa-x-brasil', '1.5.3', md);
            await expect(service.assignTenant(acme.id, 'empresa-x-brasil@1.5.3', md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_VERSION_RETIRED' });
            expect(await service.getTenant(acme.id)).toEqual({ configuration: 'empresa-x-brasil', version: '1.5.2' });
        });

        test('assignments() lists the default and every Tenant’s — what retire/test-save checks use', async () => {
            const { service, configurations, acme } = await twoTenants();
            expect(await service.assignments()).toEqual([
                { configuration: 'base', version: '1.0.0', assignedTo: 'default' },
                { configuration: 'empresa-x-brasil', version: '1.5.2', assignedTo: { tenantId: acme.id, name: 'ACME' } },
            ]);
            await expect(configurations.retire('empresa-x-brasil', '1.5.2', md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_IN_USE' });
            await service.clearTenant(acme.id, md);
            expect((await service.resolve(as('juan'))).ref.configuration).toBe('base');
        });
    });

    describe('default assignment', () => {
        test('set({ configuration, version }) / { enabled: false } / reset()', async () => {
            const { service, configurations } = await build({ configPolicy: policy('a') });
            await configurations.publishPolicy('otra', policy('o'), { version: '2.0.0' }, md);

            expect(await service.set('otra@2.0.0', md)).toMatchObject({ source: 'api', configuration: 'otra', version: '2.0.0', updatedBy: 'ana', enabled: true });
            expect((await service.set({ enabled: false }, md))).toMatchObject({ enabled: false, configuration: 'otra' });
            expect(await service.resolve()).toBeNull();
            expect(await service.reset(md)).toMatchObject({ source: 'config', configuration: 'default', version: '1.0.0', enabled: true });
        });

        test('former API: set(policy) publishes the next version of `default-api` and assigns it', async () => {
            const { service } = await build({ configPolicy: policy('a') });
            expect(await service.set(policy('b'), md)).toMatchObject({ source: 'api', configuration: 'default-api', version: '1.0.0' });
            const state = await service.set(policy('b', { rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }, { entity: 'IBAN', action: 'MASK' }] } }), md);
            expect(state).toMatchObject({ configuration: 'default-api', version: '1.1.0' });
            await expect(service.set({ ...policy(), invalid: true }, md)).rejects.toMatchObject({ httpStatus: 400 });
            expect((await service.get()).version).toBe('1.1.0');
        });

        test('other replicas pick it up within refreshMs; a failed refresh keeps what they knew', async () => {
            const shared = stores();
            const a = await build({ shared, configPolicy: policy('a') });
            const b = await build({ shared, configPolicy: policy('a') });
            await a.configurations.publishPolicy('otra', policy('o'), { version: '1.0.0' }, md);
            await a.service.set('otra@1.0.0', md);

            expect((await b.service.resolve()).ref.configuration).toBe('default');
            b.tick(30000);
            expect((await b.service.resolve()).ref.configuration).toBe('otra');

            b.service._repository.get = async () => { throw new Error('db down'); };
            b.tick(30000);
            expect((await b.service.resolve()).ref.configuration).toBe('otra');
        });
    });

    test('tests failing on this replica refuse its calls (runtime.selfTest failed) until a refresh sees them pass', async () => {
        const { service, configurations, tick } = await build({ configPolicy: policy('a'), refreshMs: 1000 });
        await configurations.createTest('default', { name: 'caso', versions: '*', text: 'x' }, md);
        env.broken = true;
        expect((await service.runSelfTests()).status).toBe('failed');
        expect((await service.resolve()).selfTest.status).toBe('failed');
        env.broken = false;
        tick(1000);
        expect((await service.resolve()).selfTest.status).toBe('passed');
    });

    test('adminRoles: changing assignments needs one of them (403)', async () => {
        const { service, tenantService } = await build({ configPolicy: policy('a'), adminRoles: ['gateway-admin'] });
        const t = await tenantService.create('ACME');
        await expect(service.set({ enabled: false }, { origin: { roles: ['user'] } })).rejects.toMatchObject({ httpStatus: 403 });
        await expect(service.assignTenant(t.id, 'default@1.0.0', { origin: { roles: ['user'] } })).rejects.toMatchObject({ httpStatus: 403 });
        await expect(service.assignTenant(t.id, 'default@1.0.0', { origin: { roles: ['gateway-admin'] } })).resolves.toEqual({ configuration: 'default', version: '1.0.0' });
    });

    test('debugAllowed: off by default, on with debugEnabled, restricted by adminRoles', async () => {
        const { service } = await build();
        expect(service.debugAllowed()).toBe(false);
        service._debugEnabled = true;
        expect(service.debugAllowed()).toBe(true);
        service._adminRoles = ['gateway-admin'];
        expect(service.debugAllowed({ origin: { roles: ['user'] } })).toBe(false);
        expect(service.debugAllowed({ origin: { roles: ['gateway-admin'] } })).toBe(true);
    });

    test('versions seeded from config are stored with the results of their cases (version screen / listings)', async () => {
        const configPolicy = { default: 'cfg@1.0.0', configurations: { cfg: { versions: { '1.0.0': policy('a') }, tests: [{ name: 'uno', text: 'x' }, { name: 'dos', text: 'y' }] } } };
        const shared = stores();
        const { configurations } = await build({ shared, configPolicy });
        expect((await configurations.listVersions('cfg'))[0].selfTest).toMatchObject({ status: 'passed', total: 2 });
        expect((await configurations.getVersion('cfg', '1.0.0')).selfTest.results.map(r => r.name)).toEqual(['dos', 'uno']); // sorted by name

        // A case added later through the API: the stored result is refreshed right away.
        await configurations.createTest('cfg', { name: 'tres', text: 'z' }, md);
        expect((await configurations.listVersions('cfg'))[0].selfTest).toMatchObject({ total: 3 });
        // …and on the next start with an edited config case list.
        const again = await build({ shared, configPolicy: { ...configPolicy, configurations: { cfg: { ...configPolicy.configurations.cfg, tests: [...configPolicy.configurations.cfg.tests, { name: 'cuatro', text: 'w' }] } } } });
        expect((await again.configurations.listVersions('cfg'))[0].selfTest).toMatchObject({ total: 4 });
    });
});
