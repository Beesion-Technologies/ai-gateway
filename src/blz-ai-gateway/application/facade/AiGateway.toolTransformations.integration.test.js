// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * MCP tool transformations (phase 2) over the real wiring:
 * AiGatewayBuilder with in-memory persistence, a fake MCP transport, the real HTTP adapter
 * (hapi, over the network) and the RPC dispatcher. Same harness as AiGateway.integration.test.js.
 */
const AiGatewayBuilder = require('../../infraestructure/build/AiGatewayBuilder.js');
const GatewayFactory = require('../../infraestructure/build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../infraestructure/build/McpConnectionsConfigParser.js');
const AiGatewayHttpAdapter = require('../../infraestructure/input/aiGateway/AiGatewayHttpAdapter.js');
const AiGatewayDispatcher = require('../../infraestructure/input/aiGateway/AiGatewayDispatcher.js');
const Helpers = require('@beesionllc/commons').Helpers;

class FakeAuthorizationRepository {
    constructor() { this.permissions = new Map(); this.roles = new Map(); }
    async getPermission(name) { return this.permissions.get(name) ?? null; }
    async getRole(name) { return this.roles.get(name) ?? null; }
    async savePermission(perm) { this.permissions.set(perm.name, perm); return perm; }
    async saveRole(role) { this.roles.set(role.name, role); return role; }
}

class FakeMcpClient {
    constructor(tools) { this._tools = tools; this.isConnected = false; }
    async connect() { this.isConnected = true; }
    async listTools() { return { tools: this._tools, nextCursor: null }; }
    async callTool(name, args) { return { content: `${name} ${JSON.stringify(args)}`, isError: false }; }
}

const TOOLS = [
    { name: 'listDebts', description: 'List debts', inputSchema: { type: 'object', properties: { debtorId: { type: 'string' }, app: { type: 'string' } }, required: ['debtorId', 'app'] } },
    { name: 'getDebt', description: 'Get a debt', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
];

const SEEDED = {
    tools: {
        debts__listDebts: {
            rename: 'consultar_deudas',
            inputSchema: { exclude: ['app'], fields: { debtorId: { rename: 'clienteId' } } },
            requestMapping: { app: "'BEE'" },
        },
    },
};

async function buildGateway(extra = {}) {
    const config = {
        security: { apiKeyEncryptionSecret: 'integration-secret', ...(extra.security ?? {}) },
        toolTransformations: { configurations: { 'demo-brasil': { description: 'Brasil', versions: { '1.0.0': SEEDED } } } },
        tenants: [
            { name: 'ACME', toolTransformation: 'demo-brasil@1.0.0', accounts: [{ name: 'main', users: [{ username: 'juan' }] }] },
            { name: 'Beta', accounts: [{ name: 'main', users: [{ username: 'ana' }] }] },
        ],
        persistence: {
            usecases: {
                document: { adapter: 'memory' }, mcp: { adapter: 'memory' },
                trace: { adapter: 'memory', prefix: 'test:' }, approval: { adapter: 'memory', prefix: 'test:' },
                conversation: { adapter: 'memory', prefix: 'test' }, exchange: { adapter: 'memory', prefix: 'test' }, exchangeTrace: { adapter: 'memory', prefix: 'test' },
                tenant: { adapter: 'memory' }, account: { adapter: 'memory' }, audit: { adapter: 'memory' },
            },
        },
    };
    const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
    gf.buildAuthorizationRepository = () => new FakeAuthorizationRepository();
    const aiGateway = await new AiGatewayBuilder().build({ factory: gf });
    aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient(TOOLS));
    await aiGateway.mcpAddConnection({ name: 'debts', transport: 'fake', implements: ['tools'], prefix: 'debts__' });
    return aiGateway;
}

const admin = { origin: { username: 'admin', roles: ['gateway-admin'] } };

describe('MCP tool transformations — real wiring', () => {
    let logSpy, warnSpy;
    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); });

    test('the config seeds the version and the Tenant assignment; capabilities announce it', async () => {
        const aiGateway = await buildGateway();
        const [acme, beta] = (await aiGateway.tenantList()).sort((a, b) => a.name.localeCompare(b.name));
        expect(await aiGateway.tenantGetToolTransformation(acme.id)).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(await aiGateway.tenantGetToolTransformation(beta.id)).toBeNull();
        expect(await aiGateway.toolTransformationListConfigurations()).toMatchObject([
            { name: 'demo-brasil', description: 'Brasil', latestVersion: '1.0.0', usedBy: 1, versions: [{ version: '1.0.0', assignedTo: [{ tenantId: acme.id, name: 'ACME' }] }] },
        ]);
        expect((await aiGateway.adminCapabilities()).toolTransformations).toEqual({ perTenant: true });

        // Resolution by caller: juan (ACME) gets the version, ana (Beta) gets nothing.
        const service = aiGateway.toolTransformations;
        expect((await service.resolve({ origin: { username: 'juan' } })).ref).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(await service.resolve({ origin: { username: 'ana' } })).toBeNull();
    });

    test('draft as YAML → checked against the registered tools → publish → assign', async () => {
        const aiGateway = await buildGateway();
        await aiGateway.toolTransformationCreateConfiguration({ name: 'demo-peru' }, admin);
        const first = await aiGateway.toolTransformationSaveDraft('demo-peru', { fromVersion: 'latest' }, admin);
        expect(first).toMatchObject({ document: { tools: {} }, documentYaml: 'tools: {}\n', suggested: { version: '1.0.0' } });

        await expect(aiGateway.toolTransformationSaveDraft('demo-peru', { documentYaml: 'tools:\n  debts__listDebts:\n    inputSchema: { exclude: [app] }\n' }, admin))
            .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
        await expect(aiGateway.toolTransformationSaveDraft('demo-peru', { documentYaml: 'tools: [' }, admin))
            .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });

        const draft = await aiGateway.toolTransformationSaveDraft('demo-peru', { documentYaml: 'tools:\n  debts__getDebt:\n    description: Una deuda\n  debts__gone:\n    hidden: true\n' }, admin);
        expect(draft.warnings).toEqual(['tools.debts__gone: there is no registered tool "debts__gone"']);
        const version = await aiGateway.toolTransformationPublishVersion('demo-peru', { notes: 'primera' }, admin);
        expect(version).toMatchObject({ version: '1.0.0', notes: 'primera', publishedBy: 'admin', documentYaml: expect.stringContaining('Una deuda') });

        const [, beta] = (await aiGateway.tenantList()).sort((a, b) => a.name.localeCompare(b.name));
        await aiGateway.tenantSetToolTransformation(beta.id, { configuration: 'demo-peru', version: '1.0.0' }, admin);
        expect((await aiGateway.toolTransformations.resolve({ origin: { username: 'ana' } })).ref).toEqual({ configuration: 'demo-peru', version: '1.0.0' });
        await aiGateway.tenantClearToolTransformation(beta.id, admin);
        expect(await aiGateway.toolTransformations.resolve({ origin: { username: 'ana' } })).toBeNull();
    });

    test('preview: the tool as the Tenant would see it, its arguments and results — no MCP call', async () => {
        const aiGateway = await buildGateway();
        const preview = await aiGateway.toolTransformationPreview({
            configuration: 'demo-brasil', version: '1.0.0', tool: 'debts__listDebts',
            args: { clienteId: '529' }, result: { structuredContent: { ok: true } },
        });
        expect(preview).toMatchObject({
            visibleName: 'consultar_deudas',
            original: { name: 'debts__listDebts' },
            transformed: { name: 'consultar_deudas', inputSchema: { properties: { clienteId: { type: 'string' } }, required: ['clienteId'] } },
            args: { debtorId: '529', app: 'BEE' },
            result: { structuredContent: { ok: true } },
            errors: [], warnings: [],
        });
        await expect(aiGateway.toolTransformationPreview({ documentYaml: 'tools: {}', tool: 'nope' })).rejects.toMatchObject({ httpStatus: 404 });
        await expect(aiGateway.toolTransformationPreview({ tool: 'debts__getDebt' })).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('admin roles: only security.toolTransformationAdminRoles can write', async () => {
        const aiGateway = await buildGateway({ security: { toolTransformationAdminRoles: ['gateway-admin'] } });
        const user = { origin: { username: 'juan', roles: ['user'] } };
        await expect(aiGateway.toolTransformationCreateConfiguration({ name: 'x' }, user)).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_TRANSFORMATION_FORBIDDEN' });
        const [acme] = await aiGateway.tenantList();
        await expect(aiGateway.tenantClearToolTransformation(acme.id, user)).rejects.toMatchObject({ httpStatus: 403 });
        expect(await aiGateway.toolTransformationListConfigurations(user)).toHaveLength(1);
    });

    test('writes leave an audit event of type toolTransformation / tenant', async () => {
        const aiGateway = await buildGateway();
        await aiGateway.toolTransformationCreateConfiguration({ name: 'auditada' }, admin);
        const [acme] = await aiGateway.tenantList();
        await aiGateway.tenantClearToolTransformation(acme.id, admin);
        const { events } = await aiGateway.auditList({}, admin);
        expect(events.find(e => e.action === 'toolTransformationCreateConfiguration')).toMatchObject({ resource: { type: 'toolTransformation', id: 'auditada' } });
        const cleared = events.find(e => e.action === 'tenantClearToolTransformation');
        expect(cleared).toMatchObject({ resource: { type: 'tenant', id: acme.id } });
        expect(cleared.before?.toolTransformation).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
        expect(cleared.after?.toolTransformation ?? null).toBeNull();
    });

    describe('HTTP and RPC', () => {
        let adapter, base, aiGateway;
        const auth = { authenticate: async () => ({ valid: true, principal: { preferred_username: 'admin', roles: ['gateway-admin'] } }) };
        const call = async (method, path, body) => {
            const res = await fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer x', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
            return { status: res.status, body: await res.json().catch(() => null) };
        };

        beforeAll(async () => {
            jest.spyOn(console, 'log').mockImplementation(() => {});
            jest.spyOn(console, 'warn').mockImplementation(() => {});
            aiGateway = await buildGateway();
            adapter = new AiGatewayHttpAdapter({ aiGateway, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
            await adapter.start();
            base = `http://127.0.0.1:${adapter._server.info.port}`;
        });
        afterAll(async () => { await adapter.stop(); jest.restoreAllMocks(); });

        test('configurations, draft, publish, version, retire and the Tenant assignment over HTTP', async () => {
            expect(await call('POST', '/mcp/tool-transformations/configurations', { name: 'http' })).toMatchObject({ status: 201, body: { name: 'http', createdBy: 'admin' } });
            expect((await call('GET', '/mcp/tool-transformations/configurations')).body.map(c => c.name)).toEqual(['demo-brasil', 'http']);
            expect(await call('PUT', '/mcp/tool-transformations/configurations/http/draft', { document: { tools: { debts__getDebt: { description: 'x' } } } }))
                .toMatchObject({ status: 200, body: { suggested: { version: '1.0.0' }, documentYaml: expect.any(String) } });
            expect(await call('PUT', '/mcp/tool-transformations/configurations/http/draft', { document: { tools: { a: { rename: 1 } } } }))
                .toMatchObject({ status: 400, body: { code: 'INVALID_TOOL_TRANSFORMATION' } });
            expect(await call('POST', '/mcp/tool-transformations/configurations/http/versions', { bump: 'minor' })).toMatchObject({ status: 201, body: { version: '1.0.0' } }); // the first version is always 1.0.0
            expect(await call('GET', '/mcp/tool-transformations/configurations/http/versions/1.0.0')).toMatchObject({ status: 200, body: { document: { tools: { debts__getDebt: { description: 'x' } } } } });
            expect((await call('GET', '/mcp/tool-transformations/configurations/http/versions')).body.map(v => v.version)).toEqual(['1.0.0']);

            const [acme] = await aiGateway.tenantList();
            expect(await call('PUT', `/tenants/${acme.id}/tool-transformation`, { configuration: 'http', version: '1.0.0' })).toMatchObject({ status: 200, body: { configuration: 'http', version: '1.0.0' } });
            expect(await call('GET', `/tenants/${acme.id}/tool-transformation`)).toMatchObject({ status: 200, body: { configuration: 'http', version: '1.0.0' } });
            expect(await call('POST', '/mcp/tool-transformations/configurations/http/versions/1.0.0/retire')).toMatchObject({ status: 409, body: { code: 'TOOL_TRANSFORMATION_IN_USE' } });
            expect((await call('DELETE', `/tenants/${acme.id}/tool-transformation`)).status).toBe(200);
            expect(await call('POST', '/mcp/tool-transformations/configurations/http/versions/1.0.0/retire')).toMatchObject({ status: 200, body: { status: 'retired' } });
            expect(await call('DELETE', '/mcp/tool-transformations/configurations/http')).toMatchObject({ status: 409, body: { code: 'TOOL_TRANSFORMATION_IN_USE' } });
            expect(await call('GET', '/mcp/tool-transformations/configurations/nope')).toMatchObject({ status: 404, body: { code: 'TOOL_TRANSFORMATION_CONFIGURATION_NOT_FOUND' } });
        });

        test('preview over HTTP', async () => {
            expect(await call('POST', '/mcp/tool-transformations/preview', { configuration: 'demo-brasil', version: '1.0.0', tool: 'debts__listDebts', args: { clienteId: '1' } }))
                .toMatchObject({ status: 200, body: { visibleName: 'consultar_deudas', args: { debtorId: '1', app: 'BEE' } } });
        });

        test('test cases over HTTP: caseYaml in and out, self-test, and the 409s', async () => {
            const caseYaml = "args: { clienteId: '9' }\nexpect:\n  visibleName: consultar_deudas\n  args: { debtorId: '9', app: BEE }\n";
            const created = await call('POST', '/mcp/tool-transformations/configurations/demo-brasil/tests', { name: 'renombra', tool: 'debts__listDebts', versions: '', caseYaml });
            expect(created).toMatchObject({ status: 201, body: { test: { name: 'renombra', versions: '*', args: { clienteId: '9' } }, results: [{ version: '1.0.0', passed: true }] } });
            const id = created.body.test.id;

            const list = await call('GET', '/mcp/tool-transformations/configurations/demo-brasil/tests');
            expect(list.body).toEqual([expect.objectContaining({ id, caseYaml: expect.stringContaining('visibleName: consultar_deudas') })]);
            expect(await call('POST', '/mcp/tool-transformations/configurations/demo-brasil/versions/1.0.0/self-test'))
                .toMatchObject({ status: 200, body: { status: 'passed', total: 1, passed: 1 } });

            // Once 1.0.0 is assigned, a case failing on it is refused.
            const [acme] = await aiGateway.tenantList();
            expect((await call('PUT', `/tenants/${acme.id}/tool-transformation`, { configuration: 'demo-brasil', version: '1.0.0' })).status).toBe(200);
            expect(await call('PUT', `/mcp/tool-transformations/configurations/demo-brasil/tests/${id}`, { name: 'renombra', tool: 'debts__listDebts', caseYaml: 'expect: { visibleName: otro }' }))
                .toMatchObject({ status: 409, body: { code: 'TOOL_TRANSFORMATION_TEST_FAILS_ON_ASSIGNED' } });
            expect(await call('POST', '/mcp/tool-transformations/configurations/demo-brasil/tests', { name: 'x', tool: 'debts__listDebts', caseYaml: 'tools: {}' }))
                .toMatchObject({ status: 400, body: { code: 'INVALID_TOOL_TRANSFORMATION' } });
            expect(await call('POST', '/mcp/tool-transformations/configurations/demo-brasil/tests', { name: 'renombra', tool: 'debts__listDebts', caseYaml }))
                .toMatchObject({ status: 409, body: { code: 'TOOL_TRANSFORMATION_TEST_NAME_TAKEN' } });

            // The editor's unsaved document, against the cases of the number it would get.
            expect(await call('POST', '/mcp/tool-transformations/self-test', { configuration: 'demo-brasil', version: '1.0.1', documentYaml: 'tools:\n  debts__listDebts:\n    rename: otro_nombre\n    inputSchema: { exclude: [app] }\n    requestMapping: { app: "\'BEE\'" }\n' }))
                .toMatchObject({ status: 200, body: { status: 'failed', total: 1, failed: 1 } });

            expect(await call('DELETE', `/mcp/tool-transformations/configurations/demo-brasil/tests/${id}`)).toMatchObject({ status: 200, body: { removed: id } });
            expect((await call('GET', '/mcp/tool-transformations/configurations/demo-brasil/tests')).body).toEqual([]);
        });

        test('the same operations over RPC', async () => {
            const rpc = new AiGatewayDispatcher(aiGateway);
            expect((await rpc.dispatch('mcp.toolTransformations.configurations.list', {}, admin)).map(c => c.name)).toContain('demo-brasil');
            expect(await rpc.dispatch('mcp.toolTransformations.versions.get', { name: 'demo-brasil', version: '1.0.0' }, admin)).toMatchObject({ version: '1.0.0' });
            const [acme] = await aiGateway.tenantList();
            expect(await rpc.dispatch('tenant.toolTransformation.set', { tenantId: acme.id, ref: 'demo-brasil@1.0.0' }, admin)).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
            expect(await rpc.dispatch('tenant.toolTransformation.get', { tenantId: acme.id }, admin)).toEqual({ configuration: 'demo-brasil', version: '1.0.0' });
            const { test } = await rpc.dispatch('mcp.toolTransformations.tests.create', { name: 'demo-brasil', test: { name: 'rpc', tool: 'debts__listDebts', expect: { visibleName: 'consultar_deudas' } } }, admin);
            expect(await rpc.dispatch('mcp.toolTransformations.tests.list', { name: 'demo-brasil', version: '1.0.0' }, admin)).toEqual([expect.objectContaining({ id: test.id })]);
            expect(await rpc.dispatch('mcp.toolTransformations.versions.selfTest', { name: 'demo-brasil', version: '1.0.0' }, admin)).toMatchObject({ status: 'passed' });
            await rpc.dispatch('mcp.toolTransformations.tests.remove', { name: 'demo-brasil', id: test.id }, admin);
        });
    });
});
