// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecureDataConfigurationService = require('./SecureDataConfigurationService');
const MemoryDocumentRepository = require('../../infraestructure/output/repository/document/MemoryDocumentRepository');
const DocumentSecureDataConfigurationRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataConfigurationRepository');
const DocumentSecureDataPolicyVersionRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataPolicyVersionRepository');
const DocumentSecureDataTestRepository = require('../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataTestRepository');

// A policy whose `marker` lets the fake runner decide: tests named "FAIL<marker>" fail on it.
const policy = (marker = 'a', extra = {}) => ({ filters: [{ name: 'regex', type: 'regex' }], rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }] }, marker, ...extra });
const runtimeBuilder = (cfg) => {
    if (cfg.invalid) throw new Error('[SecurityPolicy] Invalid security.dataProtection: bad rule');
    return cfg.enabled === false ? null : { policy: cfg };
};
const selfTestRunner = async (runtime, tests) => {
    const all = [...(runtime?.policy?.tests ?? []), ...tests];
    const results = all.map(t => ({ id: t.id ?? null, name: t.name, passed: t.name !== `FAIL${runtime?.policy?.marker}`, failures: t.name === `FAIL${runtime?.policy?.marker}` ? ['falla'] : [] }));
    const passed = results.filter(r => r.passed).length;
    return { status: !results.length ? 'none' : passed === results.length ? 'passed' : 'failed', ranAt: 't', total: results.length, passed, failed: results.length - passed, results };
};

function build({ assignments = [], adminRoles = null } = {}) {
    let id = 0;
    const service = new SecureDataConfigurationService({
        configurations: new DocumentSecureDataConfigurationRepository(new MemoryDocumentRepository()),
        versions: new DocumentSecureDataPolicyVersionRepository(new MemoryDocumentRepository()),
        tests: new DocumentSecureDataTestRepository(new MemoryDocumentRepository()),
        runtimeBuilder, selfTestRunner, adminRoles, newId: () => `t${++id}`,
    });
    service.setAssignmentsProvider(async () => assignments);
    return { service, assignments };
}
const md = { origin: { username: 'ana', roles: ['admin'] } };
const testCase = (name, versions, extra = {}) => ({ name, versions, text: 'x', expect: { blocked: false }, ...extra });

describe('SecureDataConfigurationService', () => {
    let info;
    beforeEach(() => { info = jest.spyOn(console, 'info').mockImplementation(() => {}); });
    afterEach(() => info.mockRestore());

    test('configurations: create, list, get; names validated and unique', async () => {
        const { service } = build();
        await service.createConfiguration({ name: 'empresa-x-brasil', description: 'X' }, md);
        await service.createConfiguration({ name: 'empresa-y-argentina' }, md);
        await expect(service.createConfiguration({ name: 'empresa-x-brasil' })).rejects.toMatchObject({ httpStatus: 409 });
        await expect(service.createConfiguration({ name: 'Empresa/X' })).rejects.toMatchObject({ httpStatus: 400 });
        expect(await service.createConfiguration({ name: 'Demo Brasil' }, md)).toMatchObject({ name: 'Demo Brasil' });
        expect((await service.listConfigurations()).map(c => c.name)).toEqual(['Demo Brasil', 'empresa-x-brasil', 'empresa-y-argentina']);
        expect(await service.getConfiguration('empresa-x-brasil')).toMatchObject({ name: 'empresa-x-brasil', description: 'X', createdBy: 'ana', versions: [], draft: null });
        await expect(service.getConfiguration('nope')).rejects.toMatchObject({ httpStatus: 404, code: 'SECURE_DATA_CONFIGURATION_NOT_FOUND' });
    });

    test('draft → publish: suggested number, immutable versions, draft removed', async () => {
        const { service } = build();
        await service.createConfiguration({ name: 'cfg' }, md);
        await expect(service.saveDraft('cfg', { policy: { invalid: true } }, md)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });

        const draft = await service.saveDraft('cfg', { policy: policy() }, md);
        expect(draft.suggested).toMatchObject({ bump: 'major', version: '1.0.0' });
        const v1 = await service.publish('cfg', { notes: 'primera' }, md);
        expect(v1).toMatchObject({ configuration: 'cfg', version: '1.0.0', status: 'published', notes: 'primera', publishedBy: 'ana' });
        expect(await service.getDraft('cfg')).toBeNull();

        await service.saveDraft('cfg', { policy: policy('a', { rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'MASK' }, { entity: 'IBAN', action: 'MASK' }] } }) }, md);
        expect(await service.getDraft('cfg')).toMatchObject({ baseVersion: '1.0.0', suggested: { bump: 'minor', version: '1.1.0' } });
        expect((await service.publish('cfg', {}, md)).version).toBe('1.1.0');
        await expect(service.publish('cfg', {}, md)).rejects.toMatchObject({ httpStatus: 404, code: 'SECURE_DATA_DRAFT_NOT_FOUND' });
    });

    test('number rules: free, but not existing and greater than the latest of its major line', async () => {
        const { service } = build();
        await service.publishPolicy('cfg', policy(), { version: '1.4.1' }, md);
        await service.publishPolicy('cfg', policy(), { version: '2.0.0' }, md);
        await expect(service.publishPolicy('cfg', policy(), { version: '2.0.0' }, md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_VERSION_CONFLICT' });
        await expect(service.publishPolicy('cfg', policy(), { version: '1.4.0' }, md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_VERSION_CONFLICT' });
        expect((await service.publishPolicy('cfg', policy(), { version: '1.4.2' }, md)).version).toBe('1.4.2'); // a fix for the 1.x line
        expect((await service.publishPolicy('cfg', policy(), { version: '2.1.0-beta.1' }, md)).version).toBe('2.1.0-beta.1');
        await expect(service.publishPolicy('cfg', policy(), { version: 'v3' }, md)).rejects.toMatchObject({ httpStatus: 400 });
        expect((await service.listVersions('cfg', { range: '^1.4.0' })).map(v => v.version)).toEqual(['1.4.1', '1.4.2']);
    });

    test('test cases apply to the versions their range includes (prereleases only when named)', async () => {
        const { service } = build();
        for (const v of ['1.4.1', '1.5.2', '1.5.3', '1.6.0-beta.1', '1.6.0', '2.0.0']) await service.publishPolicy('cfg', policy(), { version: v }, md);
        await service.publishPolicy('otra', policy(), { version: '1.5.2' }, md);
        await service.createTest('cfg', testCase('desde 1.5.2', '^1.5.2'), md);
        await service.createTest('cfg', testCase('beta', '>=1.6.0-beta.0'), md);

        const names = async (v) => (await service.listTests('cfg', { version: v })).map(t => t.name);
        expect(await names('1.4.1')).toEqual([]);
        expect(await names('1.5.3')).toEqual(['desde 1.5.2']);
        expect(await names('1.6.0-beta.1')).toEqual(['beta']);
        expect(await names('1.6.0')).toEqual(['beta', 'desde 1.5.2']);
        expect(await names('2.0.0')).toEqual(['beta']);
        expect(await service.listTests('otra', { version: '1.5.2' })).toEqual([]);
        await expect(service.createTest('cfg', testCase('x', 'nope'), md)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.createTest('cfg', testCase('beta', '*'), md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TEST_NAME_TAKEN' });
    });

    test('a case is run against every version of its range; failing on an assigned one → 409, not saved', async () => {
        const assignments = [{ configuration: 'cfg', version: '1.5.2', assignedTo: { tenantId: 't1', name: 'ACME' } }];
        const { service } = build({ assignments });
        await service.publishPolicy('cfg', policy('a'), { version: '1.5.2' }, md);
        await service.publishPolicy('cfg', policy('b'), { version: '1.6.0' }, md);

        const err = await service.createTest('cfg', testCase('FAILa', '^1.5.0'), md).catch(e => e);
        expect(err).toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TEST_FAILS_ON_ASSIGNED', versions: [expect.objectContaining({ version: '1.5.2', assignedTo: [{ tenantId: 't1', name: 'ACME' }] })] });
        expect(await service.listTests('cfg')).toEqual([]);

        // Failing only on an unassigned version: saved, and reported.
        const { test: saved, results } = await service.createTest('cfg', testCase('FAILb', '^1.5.0'), md);
        expect(results).toEqual([
            { version: '1.5.2', passed: true, failures: [], assignedTo: [{ tenantId: 't1', name: 'ACME' }] },
            { version: '1.6.0', passed: false, failures: ['falla'], assignedTo: [] },
        ]);
        expect(saved).toMatchObject({ id: 't2', configuration: 'cfg', versions: '^1.5.0', updatedBy: 'ana' });

        // …so 1.6.0 can't be assigned, 1.5.2 can.
        await expect(service.assertAssignable('cfg@1.6.0')).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TESTS_FAILING', failedTests: ['FAILb'] });
        await expect(service.assertAssignable({ configuration: 'cfg', version: '1.5.2' })).resolves.toEqual({ configuration: 'cfg', version: '1.5.2' });
    });

    test('stored self-test results are reused until the applicable cases change', async () => {
        const { service } = build();
        const runner = jest.fn(selfTestRunner);
        service._selfTestRunner = runner;
        await service.publishPolicy('cfg', policy('a'), { version: '1.0.0' }, md);
        expect(runner).toHaveBeenCalledTimes(1);
        await service.assertAssignable('cfg@1.0.0');
        expect(runner).toHaveBeenCalledTimes(1); // stored result still valid
        await service.createTest('cfg', testCase('nuevo', '*'), md);
        await service.assertAssignable('cfg@1.0.0');
        expect(runner).toHaveBeenCalledTimes(3); // 1 run for the new case on save + 1 full re-run
    });

    test('retire: assigned → 409; retired can no longer be assigned; configuration with versions can’t be removed', async () => {
        const assignments = [{ configuration: 'cfg', version: '1.0.0', assignedTo: 'default' }];
        const { service } = build({ assignments });
        await service.publishPolicy('cfg', policy(), { version: '1.0.0' }, md);
        await service.publishPolicy('cfg', policy(), { version: '1.1.0' }, md);
        await expect(service.retire('cfg', '1.0.0', md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_IN_USE', assignedTo: ['default'] });
        expect((await service.retire('cfg', '1.1.0', md)).status).toBe('retired');
        await expect(service.assertAssignable('cfg@1.1.0')).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_VERSION_RETIRED' });
        await expect(service.removeConfiguration('cfg', md)).rejects.toMatchObject({ httpStatus: 409 });
        expect((await service.getVersion('cfg', '1.0.0')).assignedTo).toEqual(['default']);
    });

    test('remove: the 409 says why — published versions to retire, or only retired ones kept for traceability', async () => {
        const { service } = build();
        await service.publishPolicy('cfg', policy(), { version: '1.0.0' }, md);
        await expect(service.removeConfiguration('cfg', md)).rejects.toThrow(/retire them instead/);
        await service.retire('cfg', '1.0.0', md);
        const err = await service.removeConfiguration('cfg', md).catch(e => e);
        expect(err).toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_IN_USE' });
        expect(err.message).toMatch(/retired but kept for traceability/);
        expect(err.message).not.toMatch(/retire them instead/);
    });

    test('adminRoles: writes need one of them (403); reads do not', async () => {
        const { service } = build({ adminRoles: ['gateway-admin'] });
        await expect(service.createConfiguration({ name: 'cfg' }, { origin: { roles: ['user'] } })).rejects.toMatchObject({ httpStatus: 403 });
        await service.createConfiguration({ name: 'cfg' }, { origin: { roles: ['gateway-admin'] } });
        expect(await service.listConfigurations()).toHaveLength(1);
    });

    test('seedTests: config cases synced by name (updated when they change), API cases left alone', async () => {
        const { service } = build();
        await service.createConfiguration({ name: 'cfg' }, md);
        await service.createTest('cfg', testCase('de la api', '*'), md);
        await service.seedTests('cfg', [testCase('del config', '^1.0.0'), testCase('de la api', '^9.0.0')], { sync: true });
        await service.seedTests('cfg', [testCase('del config', '^1.0.0', { text: 'cambiado' })], { sync: true });
        const tests = await service.listTests('cfg');
        expect(tests.map(t => [t.name, t.versions, t.text])).toEqual([['de la api', '*', 'x'], ['del config', '^1.0.0', 'cambiado']]);
    });

    test('description can be edited; a draft can start as a copy of a version; empty "applies to" = every version', async () => {
        const { service } = build({ assignments: [{ configuration: 'cfg', version: '1.0.0', assignedTo: 'default' }] });
        await service.createConfiguration({ name: 'cfg', description: 'vieja' }, md);
        expect(await service.updateConfiguration('cfg', { description: 'nueva' }, md)).toMatchObject({ name: 'cfg', description: 'nueva' });
        await service.publishPolicy('cfg', policy('a', { tests: [{ name: 'fija', text: 'x' }] }), { version: '1.0.0' }, md);

        const draft = await service.saveDraft('cfg', { fromVersion: '1.0.0' }, md);
        expect(draft).toMatchObject({ baseVersion: '1.0.0', policy: policy('a'), suggested: { version: '1.0.1' } }); // pinned tests not copied
        const { test } = await service.createTest('cfg', { name: 'todas', versions: '', description: 'aplica a todas', text: 'x' }, md);
        expect(test).toMatchObject({ versions: '*', description: 'aplica a todas' });
        expect((await service.listConfigurations())[0]).toMatchObject({ name: 'cfg', description: 'nueva', usedBy: 1, hasDraft: true });
    });

    test('saving a case on a version with pinned cases checks THIS case (not the pinned ones)', async () => {
        const { service } = build({ assignments: [{ configuration: 'cfg', version: '1.0.0', assignedTo: 'default' }] });
        await service.publishPolicy('cfg', policy('a', { tests: [{ name: 'fija que pasa', text: 'x' }] }), { version: '1.0.0' }, md);
        await expect(service.createTest('cfg', testCase('FAILa', '*'), md)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_TEST_FAILS_ON_ASSIGNED' });
    });
});
