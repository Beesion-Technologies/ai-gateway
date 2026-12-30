// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * MCP tool transformations applied (phase 3) over the real wiring:
 * listing, get, call through the facade and through Orchestrator.callTool (agent tasks), the
 * version pinned by a task, traces, and view=original. The MCP server is a fake transport that
 * records what it really receives — it only ever sees original names and arguments.
 */
const AiGatewayBuilder = require('../../infraestructure/build/AiGatewayBuilder.js');
const GatewayFactory = require('../../infraestructure/build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../infraestructure/build/McpConnectionsConfigParser.js');
const AiGatewayDispatcher = require('../../infraestructure/input/aiGateway/AiGatewayDispatcher.js');
const AiExecutionService = require('./AiExecutionService.js');
const Helpers = require('@beesionllc/commons').Helpers;

class FakeAuthorizationRepository {
    constructor() { this.permissions = new Map(); this.roles = new Map(); }
    async getPermission(name) { return this.permissions.get(name) ?? null; }
    async getRole(name) { return this.roles.get(name) ?? null; }
    async savePermission(perm) { this.permissions.set(perm.name, perm); return perm; }
    async saveRole(role) { this.roles.set(role.name, role); return role; }
}

const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];

class FakeMcpClient {
    constructor(tools, calls) { this._tools = tools; this._calls = calls; this.isConnected = false; }
    async connect() { this.isConnected = true; }
    async listTools() { return { tools: this._tools, nextCursor: null }; }
    async callTool(name, args) {
        this._calls.push({ name, args });
        if (name === 'payDebt') return { isError: true, content: text({ error: 'not found', id: args.id }), _meta: { upstream: { status: 404, source: 'backend' } } };
        if (name === 'expired') return { isError: true, content: text('token expired'), _meta: { upstream: { status: 401, source: 'backend' } } };
        if (name === 'listDebts') return { isError: false, content: text({ items: [{ id: 'd1', amount: 10 }, { id: 'd2', amount: 5 }] }) };
        return { isError: false, content: text({ called: name, args }) };
    }
}

const TOOLS = [
    { name: 'listDebts', description: 'List debts', inputSchema: { type: 'object', properties: { debtorId: { type: 'string' }, app: { type: 'string' } }, required: ['debtorId', 'app'] } },
    { name: 'getDebt', description: 'Get a debt', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'payDebt', description: 'Pay a debt', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'expired', description: 'Always 401', inputSchema: { type: 'object', properties: {} } },
    { name: 'plain', description: 'Untouched', inputSchema: { type: 'object', properties: {} } },
];

const V1 = {
    tools: {
        debts__listDebts: {
            rename: 'consultar_deudas',
            description: 'Deudas de un cliente',
            inputSchema: { exclude: ['app'], fields: { debtorId: { rename: 'clienteId' } } },
            requestMapping: { app: "'BEE'" },
            responseMapping: '{ "total": $sum(items.amount), "cantidad": $count(items) }',
        },
        debts__getDebt: { hidden: true },
        debts__payDebt: { errorMapping: { 404: '{ "mensaje": "La deuda " & id & " no existe" }' } },
        debts__expired: { errorMapping: { 401: { mensaje: 'sesión vencida' } } },
    },
};
const V2 = { tools: { debts__listDebts: { rename: 'deudas', inputSchema: { exclude: ['app'] }, requestMapping: { app: "'V2'" } } } };

async function buildGateway(extra = {}) {
    const config = {
        security: { apiKeyEncryptionSecret: 'integration-secret', ...(extra.security ?? {}) },
        toolTransformations: { configurations: { demo: { versions: { '1.0.0': V1, '2.0.0': V2 } } } },
        tenants: [
            { name: 'ACME', toolTransformation: 'demo@1.0.0', accounts: [{ name: 'main', users: [{ username: 'juan' }] }] },
            { name: 'Beta', accounts: [{ name: 'main', users: [{ username: 'ana' }] }] },
        ],
        persistence: {
            usecases: {
                document: { adapter: 'memory' }, mcp: { adapter: 'memory' },
                trace: { adapter: 'memory', prefix: 'test:' }, approval: { adapter: 'memory', prefix: 'test:' },
                conversation: { adapter: 'memory', prefix: 'test' }, exchange: { adapter: 'memory', prefix: 'test' }, exchangeTrace: { adapter: 'memory', prefix: 'test' },
                tenant: { adapter: 'memory' }, account: { adapter: 'memory' },
            },
        },
    };
    const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
    gf.buildAuthorizationRepository = () => new FakeAuthorizationRepository();
    const aiGateway = await new AiGatewayBuilder().build({ factory: gf });
    const calls = [];
    aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient(TOOLS, calls));
    await aiGateway.mcpAddConnection({ name: 'debts', transport: 'fake', implements: ['tools'], prefix: 'debts__' });
    await aiGateway.a2aLoadAuthorization({
        permissions: [{ name: 'debts-all', tools: ['debts__*'] }],
        roles: [{ name: 'user', permissions: ['debts-all'] }],
    });
    return { aiGateway, calls };
}

const juan = { origin: { username: 'juan', roles: ['user'] } };   // ACME → demo@1.0.0
const ana = { origin: { username: 'ana', roles: ['user'] } };     // Beta → no transformation
const names = (page) => page.tools.map(t => t.name).sort();

describe('MCP tool transformations applied — real wiring', () => {
    let logSpy, warnSpy, infoSpy;
    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    });
    afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); infoSpy.mockRestore(); });

    test('listing: each Tenant sees its own view; a Tenant without assignment sees the originals', async () => {
        const { aiGateway } = await buildGateway();

        const forJuan = await aiGateway.mcpSearchTools({ limit: 50 }, juan);
        expect(names(forJuan)).toEqual(['consultar_deudas', 'debts__expired', 'debts__payDebt', 'debts__plain']);
        expect(forJuan.total).toBe(4);
        const listed = forJuan.tools.find(t => t.name === 'consultar_deudas');
        expect(listed).toMatchObject({
            description: 'Deudas de un cliente',
            inputSchema: { properties: { clienteId: { type: 'string' } }, required: ['clienteId'] },
            annotations: { connection: 'debts', transformation: { originalName: 'debts__listDebts', configuration: 'demo', version: '1.0.0' } },
        });
        expect(listed.inputSchema.properties.app).toBeUndefined();

        expect(names(await aiGateway.mcpSearchTools({ limit: 50 }, ana))).toEqual(['debts__expired', 'debts__getDebt', 'debts__listDebts', 'debts__payDebt', 'debts__plain']);
        expect(names(await aiGateway.mcpListTools('debts', {}, juan))).toEqual(['consultar_deudas', 'debts__expired', 'debts__payDebt', 'debts__plain']);
    });

    test('callable listing: grants on the original names, transformed view, pages over what is visible', async () => {
        const { aiGateway } = await buildGateway();
        const pages = [];
        let after = null;
        do {
            pages.push(await aiGateway.mcpSearchCallableTools({ limit: 2, after }, juan));
            after = pages.at(-1).next;
        } while (after);
        expect(pages.every(p => p.tools.length > 0 && p.tools.length <= 2)).toBe(true);
        expect(pages.flatMap(names).sort()).toEqual(['consultar_deudas', 'debts__expired', 'debts__payDebt', 'debts__plain']);
        expect((await aiGateway.mcpSearchCallableTools({}, { origin: { username: 'juan', roles: [] } })).tools).toEqual([]);
    });

    test('get: by the name the Tenant sees; originals renamed or hidden for it are not found', async () => {
        const { aiGateway } = await buildGateway();
        expect(await aiGateway.mcpGetTool('consultar_deudas', juan)).toMatchObject({ name: 'consultar_deudas' });
        expect(await aiGateway.mcpGetTool('debts__listDebts', juan)).toBeNull();
        expect(await aiGateway.mcpGetTool('debts__getDebt', juan)).toBeNull();
        expect(await aiGateway.mcpGetTool('debts__listDebts', ana)).toMatchObject({ name: 'debts__listDebts' });
        // Agents list registered names: a2aGetTool gives the Tenant's view of them.
        expect(await aiGateway.a2aGetTool('debts__listDebts', juan)).toMatchObject({ name: 'consultar_deudas' });
        expect(await aiGateway.a2aGetTool('debts__getDebt', juan)).toBeNull();
        expect(await aiGateway.a2aGetTool('debts__listDebts', ana)).toMatchObject({ name: 'debts__listDebts' });
    });

    test('call: the MCP server only sees the original name and arguments; the result is mapped', async () => {
        const { aiGateway, calls } = await buildGateway();
        const result = await aiGateway.mcpCallTool('consultar_deudas', { clienteId: '529' }, juan);
        expect(calls).toEqual([{ name: 'listDebts', args: { debtorId: '529', app: 'BEE' } }]);
        expect(result).toMatchObject({ structuredContent: { total: 15, cantidad: 2 } });
        expect(JSON.parse(result.content[0].text)).toEqual({ total: 15, cantidad: 2 });

        // Invalid against the transformed schema: 400 before any call.
        await expect(aiGateway.mcpCallTool('consultar_deudas', {}, juan)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_ARGUMENTS' });
        // The original name of a renamed tool, and a hidden tool, don't exist for this Tenant.
        await expect(aiGateway.mcpCallTool('debts__listDebts', { debtorId: '1', app: 'X' }, juan)).rejects.toMatchObject({ httpStatus: 404, code: 'TOOL_NOT_FOUND' });
        await expect(aiGateway.mcpCallTool('debts__getDebt', { id: '1' }, juan)).rejects.toMatchObject({ httpStatus: 404 });
        // Untransformed tools and Tenants without assignment: as today.
        await aiGateway.mcpCallTool('debts__plain', {}, juan);
        await aiGateway.mcpCallTool('debts__listDebts', { debtorId: '7', app: 'OWN' }, ana);
        expect(calls.slice(1)).toEqual([{ name: 'plain', args: {} }, { name: 'listDebts', args: { debtorId: '7', app: 'OWN' } }]);
    });

    test('RBAC is checked on the original name before the call is translated', async () => {
        const { aiGateway, calls } = await buildGateway();
        const nobody = { origin: { username: 'juan', roles: ['no-grants'] } };
        await expect(aiGateway.mcpCallTool('consultar_deudas', {}, nobody)).rejects.toMatchObject({ httpStatus: 403 });
        await expect(aiGateway.a2aCallTool('t-0', 'consultar_deudas', {}, nobody)).rejects.toThrow();
        expect(calls).toEqual([]);
    });

    test('errorMapping: an upstream status with a mapping is a result the LLM can act on', async () => {
        const { aiGateway } = await buildGateway();
        const mapped = await aiGateway.mcpCallTool('debts__payDebt', { id: 'd9' }, juan);
        expect(mapped).toMatchObject({ structuredContent: { httpStatus: 404, mensaje: 'La deuda d9 no existe' }, upstream: { status: 404 } });
        expect(mapped.isError).toBeUndefined();

        // Through an agent task: same mapping, `upstream` kept so the agent still aborts on its statuses.
        const viaTask = await aiGateway.a2aCallTool('t-1', 'debts__expired', {}, juan);
        expect(viaTask).toMatchObject({ isError: false, upstream: { status: 401 } });
        expect(JSON.parse(viaTask.content[0].text)).toEqual({ httpStatus: 401, mensaje: 'sesión vencida' });

        // Without the transformation the upstream error propagates as before.
        await expect(aiGateway.mcpCallTool('debts__payDebt', { id: 'd9' }, ana)).rejects.toMatchObject({ httpStatus: 404, upstream: { status: 404 } });
        expect(await aiGateway.a2aCallTool('t-2', 'debts__payDebt', { id: 'd9' }, ana)).toMatchObject({ isError: true, upstream: { status: 404 } });
    });

    test('agent tasks: traces keep the original name, both argument sets and the original result', async () => {
        const { aiGateway, calls } = await buildGateway();
        const result = await aiGateway.a2aCallTool('t-3', 'consultar_deudas', { clienteId: '529' }, juan);
        expect(calls).toEqual([{ name: 'listDebts', args: { debtorId: '529', app: 'BEE' } }]);
        expect(JSON.parse(result.content[0].text)).toEqual({ total: 15, cantidad: 2 });

        const entries = await aiGateway.a2aGetTrace('t-3');
        expect(entries.map(e => e.type)).toEqual(['mcp_call', 'mcp_result']);
        const call = entries.find(e => e.type === 'mcp_call');
        const res = entries.find(e => e.type === 'mcp_result');
        expect(call.data ?? call).toMatchObject({
            tool: 'debts__listDebts', input: { debtorId: '529', app: 'BEE' }, llmInput: { clienteId: '529' },
            transformation: { configuration: 'demo', version: '1.0.0', exposedAs: 'consultar_deudas' },
        });
        expect(res.data ?? res).toMatchObject({ tool: 'debts__listDebts', originalContent: text({ items: [{ id: 'd1', amount: 10 }, { id: 'd2', amount: 5 }] }) });
    });

    test('a task keeps the version it started with, also "none"', async () => {
        const { aiGateway, calls } = await buildGateway();
        const [acme] = (await aiGateway.tenantList()).sort((a, b) => a.name.localeCompare(b.name));

        // The Tenant moves to 2.0.0 while a task pinned to 1.0.0 is running.
        await aiGateway.tenantSetToolTransformation(acme.id, 'demo@2.0.0', { origin: { username: 'admin', roles: [] } });
        const pinned = { ...juan, toolTransformation: 'demo@1.0.0' };
        await aiGateway.a2aCallTool('t-4', 'consultar_deudas', { clienteId: '1' }, pinned);
        expect(calls.pop()).toEqual({ name: 'listDebts', args: { debtorId: '1', app: 'BEE' } });
        expect(await aiGateway.a2aGetTool('debts__listDebts', pinned)).toMatchObject({ name: 'consultar_deudas' });

        // Not pinned: the Tenant's current assignment.
        await aiGateway.mcpCallTool('deudas', { debtorId: '2' }, juan);
        expect(calls.pop()).toEqual({ name: 'listDebts', args: { debtorId: '2', app: 'V2' } });

        // Pinned to none: no transformation even though the Tenant has one.
        const none = { ...juan, toolTransformation: null };
        await aiGateway.a2aCallTool('t-5', 'debts__listDebts', { debtorId: '3', app: 'RAW' }, none);
        expect(calls.pop()).toEqual({ name: 'listDebts', args: { debtorId: '3', app: 'RAW' } });
    });

    test('sendTask pins the caller\'s version in the task metadata, overwriting what the payload claims', async () => {
        const { aiGateway } = await buildGateway();
        const sent = [];
        aiGateway._orchestrator._agentGateway.sendTask = async (agent, payload) => { sent.push(payload.message.metadata); return { id: 'task-x', status: { state: 'submitted' } }; };
        aiGateway._orchestrator._agentGateway.getCard = async () => null;
        aiGateway._orchestrator._accessPolicy = null;
        const message = { role: 'user', parts: [{ type: 'text', text: 'hola' }], metadata: { skill: 's', toolTransformation: 'demo@2.0.0' } };
        await aiGateway._orchestrator.sendTask('agent', { message }, juan);
        await aiGateway._orchestrator.sendTask('agent', { message }, ana);
        expect(sent.map(m => m.toolTransformation)).toEqual(['demo@1.0.0', null]);
    });

    test('agents build their LLM tool list from registered names, through the task\'s pinned version', async () => {
        const { aiGateway } = await buildGateway();
        const exec = new AiExecutionService({ aiGateway });
        // In-process: the facade's a2aIsToolAllowed reads origin.roles.
        const md = { ...juan, toolTransformation: 'demo@1.0.0' };
        const tools = await exec.buildMcpTools(['debts__listDebts', 'debts__getDebt', 'debts__plain'], 'mcp__', md);
        expect(tools.map(t => t.function.name)).toEqual(['mcp__consultar_deudas', 'mcp__debts__plain']);
        expect(tools[0].function.parameters.properties).toEqual({ clienteId: { type: 'string' } });
    });

    test('view=original: the untransformed tools, only for toolTransformationAdminRoles', async () => {
        const { aiGateway } = await buildGateway({ security: { toolTransformationAdminRoles: ['gateway-admin'] } });
        await expect(aiGateway.mcpSearchTools({ view: 'original' }, juan)).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_TRANSFORMATION_FORBIDDEN' });
        const adminOfAcme = { origin: { username: 'juan', roles: ['gateway-admin'] } };
        expect(names(await aiGateway.mcpSearchTools({ view: 'original', limit: 50 }, adminOfAcme))).toContain('debts__listDebts');
        expect(names(await aiGateway.mcpSearchTools({ limit: 50 }, adminOfAcme))).toContain('consultar_deudas');
    });

    test('RPC: a2a.getTool and a trusted relay\'s pinned version reach the facade', async () => {
        const { aiGateway, calls } = await buildGateway();
        const rpc = new AiGatewayDispatcher(aiGateway);
        expect(await rpc.dispatch('a2a.getTool', { toolName: 'debts__listDebts' }, juan)).toMatchObject({ name: 'consultar_deudas' });
        await rpc.dispatch('a2a.callTool', { taskId: 't-6', toolName: 'consultar_deudas', args: { clienteId: '9' } }, juan);
        expect(calls.pop()).toEqual({ name: 'listDebts', args: { debtorId: '9', app: 'BEE' } });
    });
});
