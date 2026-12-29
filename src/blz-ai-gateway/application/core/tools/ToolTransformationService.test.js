// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolTransformationService = require('./ToolTransformationService.js');
const ToolTransformationConfigurationService = require('./ToolTransformationConfigurationService.js');
const MemoryDocumentRepository = require('../../../infraestructure/output/repository/document/MemoryDocumentRepository.js');
const DocumentSecureDataConfigurationRepository = require('../../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataConfigurationRepository.js');
const DocumentSecureDataPolicyVersionRepository = require('../../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataPolicyVersionRepository.js');
const DocumentSecureDataTestRepository = require('../../../infraestructure/output/repository/secureDataPolicy/DocumentSecureDataTestRepository.js');

const registered = [
    { name: 'debts__list', inputSchema: { type: 'object', properties: { debtorId: { type: 'string' }, app: { type: 'string' } }, required: ['debtorId', 'app'] } },
    { name: 'debts__get', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
];

const v1 = {
    tools: {
        debts__list: {
            rename: 'consultar_deudas',
            inputSchema: { exclude: ['app'], fields: { debtorId: { rename: 'clienteId' } } },
            requestMapping: { app: "'BEE'" },
        },
    },
};

class FakeTenants {
    constructor() {
        this.tenants = new Map([['t1', { id: 't1', name: 'ACME' }], ['t2', { id: 't2', name: 'Beta' }]]);
        this.accounts = new Map([['juan', 't1'], ['ana', 't2']]);
    }
    async get(id) {
        const t = this.tenants.get(id);
        if (!t) throw Object.assign(new Error(`Tenant ${id} not found`), { httpStatus: 404 });
        return { ...t };
    }
    async list() { return [...this.tenants.values()].map(t => ({ ...t })); }
    async setToolTransformation(id, ref) { this.tenants.get(id).toolTransformation = ref; }
}

function build({ adminRoles = null, configSeed = null, tools = registered } = {}) {
    const tenants = new FakeTenants();
    const tenantResolver = { enabled: true, resolveTenant: async (u) => (tenants.accounts.has(u) ? tenants.get(tenants.accounts.get(u)) : null) };
    const configurations = new ToolTransformationConfigurationService({
        configurations: new DocumentSecureDataConfigurationRepository(new MemoryDocumentRepository(), { field: 'document' }),
        versions: new DocumentSecureDataPolicyVersionRepository(new MemoryDocumentRepository(), { field: 'document', codePrefix: 'TOOL_TRANSFORMATION' }),
        tests: new DocumentSecureDataTestRepository(new MemoryDocumentRepository()),
        toolsProvider: async () => tools,
        adminRoles,
    });
    const service = new ToolTransformationService({ configurations, tenantResolver, tenantService: tenants, configSeed, adminRoles });
    return { service, configurations, tenants };
}

async function published(service, document = v1, version = '1.0.0') {
    await service.configurations.createConfiguration({ name: 'demo-brasil', description: 'Brasil' });
    await service.configurations.saveDraft('demo-brasil', { document });
    return service.configurations.publish('demo-brasil', { version });
}

const as = (username, roles = []) => ({ origin: { username, roles } });

describe('ToolTransformationConfigurationService', () => {
    test('configuration → draft → publish with the suggested number; the version is immutable', async () => {
        const { service } = build();
        await service.init();
        await service.configurations.createConfiguration({ name: 'demo-brasil' }, as('admin'));
        const draft = await service.configurations.saveDraft('demo-brasil', { document: v1 }, as('admin'));
        expect(draft).toMatchObject({ configuration: 'demo-brasil', document: v1, baseVersion: null, suggested: { bump: 'major', version: '1.0.0' }, warnings: [] });

        const record = await service.configurations.publish('demo-brasil', {}, as('admin'));
        expect(record).toMatchObject({ configuration: 'demo-brasil', version: '1.0.0', document: v1, status: 'published', publishedBy: 'admin' });
        expect(await service.configurations.getDraft('demo-brasil')).toBeNull();

        // A new draft from 1.0.0 with only a description → patch.
        const next = JSON.parse(JSON.stringify(v1));
        next.tools.debts__list.description = 'Deudas';
        expect((await service.configurations.saveDraft('demo-brasil', { document: next })).suggested).toMatchObject({ bump: 'patch', version: '1.0.1' });
        await expect(service.configurations.publish('demo-brasil', { version: '1.0.0' }))
            .rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_TRANSFORMATION_VERSION_CONFLICT' });
    });

    test('an invalid document, or one that breaks against the registered tools, is a 400', async () => {
        const { service } = build();
        await service.configurations.createConfiguration({ name: 'c' });
        await expect(service.configurations.saveDraft('c', { document: { tools: { x: { rename: 'bad name' } } } }))
            .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        // `app` is required by the tool: excluding it needs a value.
        await expect(service.configurations.saveDraft('c', { document: { tools: { debts__list: { inputSchema: { exclude: ['app'] } } } } }))
            .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION', details: { errors: [expect.stringContaining('"app" is required')] } });
        // Renaming onto another visible tool.
        await expect(service.configurations.saveDraft('c', { document: { tools: { debts__list: { rename: 'debts__get', inputSchema: { exclude: ['app'] }, requestMapping: { app: "'x'" } } } } }))
            .rejects.toMatchObject({ httpStatus: 400 });
    });

    test('what is no longer registered comes back as warnings, not errors', async () => {
        const { service } = build();
        await service.configurations.createConfiguration({ name: 'c' });
        const draft = await service.configurations.saveDraft('c', { document: { tools: { gone__tool: { description: 'x' } } } });
        expect(draft.warnings).toEqual(['tools.gone__tool: there is no registered tool "gone__tool"']);
        const record = await service.configurations.publish('c', {});
        expect((await service.configurations.getVersion('c', record.version)).warnings).toHaveLength(1);
    });

    test('names and versions are validated with this feature’s error code', async () => {
        const { service } = build();
        await expect(service.configurations.createConfiguration({ name: 'a@b' })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        await published(service);
        await service.configurations.saveDraft('demo-brasil', { fromVersion: '1.0.0' });
        await expect(service.configurations.publish('demo-brasil', { version: 'uno' })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
    });

    test('admin roles: writes are 403 TOOL_TRANSFORMATION_FORBIDDEN for other roles; reads stay open', async () => {
        const { service } = build({ adminRoles: ['gateway-admin'] });
        await expect(service.configurations.createConfiguration({ name: 'c' }, as('juan', ['user']))).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_TRANSFORMATION_FORBIDDEN' });
        await service.configurations.createConfiguration({ name: 'c' }, as('admin', ['gateway-admin']));
        expect(await service.configurations.listConfigurations()).toHaveLength(1);
    });
});

describe('ToolTransformationService', () => {
    test('no assignment → no transformation (there is no default)', async () => {
        const { service } = build();
        await published(service);
        expect(await service.resolve(as('juan'))).toBeNull();
        expect(await service.resolve({})).toBeNull();
        expect(await service.resolve(as('stranger'))).toBeNull();
        expect(await service.getTenant('t1')).toBeNull();
    });

    test('a Tenant’s users get its version; other Tenants nothing; a pinned ref wins', async () => {
        const { service } = build();
        await published(service);
        expect(await service.assignTenant('t1', 'demo-brasil@1.0.0', as('admin'))).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(await service.getTenant('t1')).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });

        const runtime = await service.resolve(as('juan'));
        expect(runtime.ref).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(runtime.visibleName('debts__list')).toBe('consultar_deudas');
        expect(await service.refFor(as('juan'))).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(await service.resolve(as('ana'))).toBeNull();
        expect(await service.resolve(as('ana'), { ref: { configuration: 'demo-brasil', version: '1.0.0' } })).toBe(runtime);
    });

    test('the same runtime is reused per version; clearTenant goes back to none', async () => {
        const { service } = build();
        await published(service);
        await service.assignTenant('t1', { configuration: 'demo-brasil', version: '1.0.0' });
        expect(await service.resolve(as('juan'))).toBe(await service.runtimeFor('demo-brasil@1.0.0'));
        await service.clearTenant('t1');
        expect(await service.resolve(as('juan'))).toBeNull();
    });

    test('assignments show in the configuration; an assigned version can’t be retired, a retired one can’t be assigned', async () => {
        const { service } = build();
        await published(service);
        await service.assignTenant('t1', 'demo-brasil@1.0.0');
        const [config] = await service.configurations.listConfigurations();
        expect(config).toMatchObject({ name: 'demo-brasil', latestVersion: '1.0.0', usedBy: 1, versions: [{ version: '1.0.0', assignedTo: [{ tenantId: 't1', name: 'ACME' }] }] });
        await expect(service.configurations.retire('demo-brasil', '1.0.0')).rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_TRANSFORMATION_IN_USE' });

        await service.clearTenant('t1');
        await service.configurations.retire('demo-brasil', '1.0.0');
        await expect(service.assignTenant('t1', 'demo-brasil@1.0.0')).rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_TRANSFORMATION_VERSION_RETIRED' });
    });

    test('assigning an unknown version or tenant fails; writes need the admin role', async () => {
        const { service } = build({ adminRoles: ['gateway-admin'] });
        const admin = as('admin', ['gateway-admin']);
        await service.configurations.createConfiguration({ name: 'demo-brasil' }, admin);
        await service.configurations.saveDraft('demo-brasil', { document: v1 }, admin);
        await service.configurations.publish('demo-brasil', { version: '1.0.0' }, admin);
        await expect(service.assignTenant('t1', 'demo-brasil@9.9.9', admin)).rejects.toMatchObject({ httpStatus: 404, code: 'TOOL_TRANSFORMATION_VERSION_NOT_FOUND' });
        await expect(service.assignTenant('nope', 'demo-brasil@1.0.0', admin)).rejects.toMatchObject({ httpStatus: 404 });
        await expect(service.assignTenant('t1', 'demo-brasil@1.0.0', as('juan', ['user']))).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_TRANSFORMATION_FORBIDDEN' });
        await expect(service.clearTenant('t1', as('juan', ['user']))).rejects.toMatchObject({ httpStatus: 403 });
    });

    test('config seed: versions are published once; a changed one keeps the stored version', async () => {
        const configSeed = { configurations: { 'demo-brasil': { description: 'Brasil', versions: { '1.1.0': v1, '1.0.0': { tools: {} } } } } };
        const { service, configurations } = build({ configSeed });
        await service.init();
        expect((await configurations.listVersions('demo-brasil')).map(v => v.version)).toEqual(['1.0.0', '1.1.0']);
        expect(await configurations.getConfiguration('demo-brasil')).toMatchObject({ description: 'Brasil' });

        // Second boot (another replica, or a restart) with an edited 1.1.0: nothing is re-published.
        configSeed.configurations['demo-brasil'].versions['1.1.0'] = { tools: { debts__get: { description: 'x' } } };
        await service.init();
        expect((await configurations.getVersionRecord({ configuration: 'demo-brasil', version: '1.1.0' })).document).toEqual(v1);
    });

    test('an invalid version in config stops the start', async () => {
        const { service } = build({ configSeed: { configurations: { c: { versions: { '1.0.0': { tools: { x: { rename: 3 } } } } } } } });
        await expect(service.init()).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        const { service: bad } = build({ configSeed: { configurations: { c: { versions: { uno: { tools: {} } } } } } });
        await expect(bad.init()).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
    });

    test('without tenants: nothing to resolve, and assigning is 400 TENANTS_NOT_CONFIGURED', async () => {
        const { configurations } = build();
        const service = new ToolTransformationService({ configurations });
        expect(await service.resolve(as('juan'))).toBeNull();
        await expect(service.assignTenant('t1', 'a@1.0.0')).rejects.toMatchObject({ httpStatus: 400, code: 'TENANTS_NOT_CONFIGURED' });
        expect(await service.assignments()).toEqual([]);
    });
});

describe('ToolTransformation test cases (phase 5)', () => {
    const ok = { name: 've el nombre nuevo', tool: 'debts__list', args: { clienteId: '7' }, expect: { visibleName: 'consultar_deudas', args: { debtorId: '7', app: 'BEE' } } };
    const v2 = { tools: { debts__list: { ...v1.tools.debts__list, requestMapping: { app: "'OTRA'" } } } };

    test('a version whose cases fail cannot be assigned (409 TESTS_FAILING); a passing one can', async () => {
        const { service } = build();
        await published(service);
        await service.configurations.createTest('demo-brasil', { ...ok, versions: '^1.0.0' }, as('admin'));
        await service.configurations.saveDraft('demo-brasil', { document: v2 });
        const record = await service.configurations.publish('demo-brasil', { version: '1.1.0' });
        expect(record.selfTest).toMatchObject({ status: 'failed', total: 1, failed: 1 });

        await expect(service.assignTenant('t1', 'demo-brasil@1.1.0', as('admin')))
            .rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_TRANSFORMATION_TESTS_FAILING', failedTests: ['ve el nombre nuevo'] });
        expect(await service.assignTenant('t1', 'demo-brasil@1.0.0', as('admin'))).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
    });

    test('a case that fails on an assigned version is not saved (409 TEST_FAILS_ON_ASSIGNED)', async () => {
        const { service } = build();
        await published(service);
        await service.assignTenant('t1', 'demo-brasil@1.0.0', as('admin'));
        const failing = { ...ok, name: 'falla', expect: { visibleName: 'otro' } };
        await expect(service.configurations.createTest('demo-brasil', failing, as('admin')))
            .rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_TRANSFORMATION_TEST_FAILS_ON_ASSIGNED' });
        expect(await service.configurations.listTests('demo-brasil')).toHaveLength(0);

        // Narrowing its range past the assigned version lets it in.
        const { test, results } = await service.configurations.createTest('demo-brasil', { ...failing, versions: '>=2.0.0' }, as('admin'));
        expect(test.versions).toBe('>=2.0.0');
        expect(results).toEqual([]);
    });

    test('an invalid case is a 400 with this feature’s code', async () => {
        const { service } = build();
        await published(service);
        await expect(service.configurations.createTest('demo-brasil', { name: 'x', tool: 'debts__list', expect: {} }))
            .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION', details: { errors: [expect.stringContaining('`expect`')] } });
    });

    test('saving a case keeps a copy of its tool, used when the tool is not registered', async () => {
        const tools = [...registered];
        const { service } = build({ tools });
        await published(service);
        const { test } = await service.configurations.createTest('demo-brasil', ok, as('admin'));
        expect(test.toolSnapshot).toEqual({ name: 'debts__list', inputSchema: registered[0].inputSchema });

        tools.length = 0;   // the connection went down
        const updated = await service.configurations.updateTest('demo-brasil', test.id, { ...ok, description: 'otra' }, as('admin'));
        expect(updated.test.toolSnapshot).toEqual(test.toolSnapshot);
        expect((await service.configurations.runSelfTests('demo-brasil', '1.0.0')).results[0]).toMatchObject({ passed: true, toolDefinition: 'snapshot' });
    });

    test('the draft runs the cases of the number it would be published with', async () => {
        const { service } = build();
        await published(service);
        await service.configurations.createTest('demo-brasil', { ...ok, versions: '^1.0.0' });
        await service.configurations.saveDraft('demo-brasil', { document: v2 });
        // A changed requestMapping suggests 2.0.0: outside ^1.0.0, so nothing applies.
        expect(await service.configurations.runSelfTests('demo-brasil', 'draft')).toMatchObject({ status: 'none' });
        await service.configurations.createTest('demo-brasil', { ...ok, name: 'todas', versions: '*' });
        expect(await service.configurations.runSelfTests('demo-brasil', 'draft')).toMatchObject({ status: 'failed', total: 1 });
    });

    test('cases from config are seeded and the seeded versions tested with them', async () => {
        const { service } = build({ configSeed: { configurations: { seeded: { versions: { '1.0.0': v1 }, tests: [{ ...ok, versions: '*' }] } } } });
        await service.init();
        expect(await service.configurations.listTests('seeded')).toEqual([expect.objectContaining({ name: 've el nombre nuevo', source: 'config' })]);
        expect((await service.configurations.getVersion('seeded', '1.0.0')).selfTest).toMatchObject({ status: 'passed', total: 1 });
    });
});
