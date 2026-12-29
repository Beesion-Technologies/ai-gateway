// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { AccessPolicy, PREAUTHORIZED } = require('./AccessPolicy');
const McpGateway = require('../McpGateway');
const AgentGateway = require('../AgentGateway');
const McpGatewayBuilder = require('../../../infraestructure/build/McpGatewayBuilder');
const AgentGatewayBuilder = require('../../../infraestructure/build/AgentGatewayBuilder');
const GatewayFactory = require('../../../infraestructure/build/GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;
const McpConnectionsConfigParser = require('../../../infraestructure/build/McpConnectionsConfigParser');
const factory = () => new GatewayFactory({ config: memoryConfig(), helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });

const memoryConfig = (extra = {}) => ({
    persistence: { usecases: { document: { adapter: 'memory' }, mcp: { adapter: 'memory' }, authorization: { adapter: 'memory', prefix: 'T' }, session: { adapter: 'memory', prefix: 't:' }, activeSession: { adapter: 'memory', prefix: 't:' } } },
    authorization: {
        permissions: [{ name: 'billing-read', tools: ['billing__get*'], skills: ['debtor__summary'] }],
        roles: [{ name: 'agent', permissions: ['billing-read'] }],
    },
    ...extra,
});

function toolRepo() {
    const tool = { name: 'billing__getInvoice', inputSchema: {}, annotations: { connection: 'billing', enabled: true } };
    return { getTool: jest.fn(async (n) => (n.startsWith('billing__') ? { ...tool, name: n } : null)) };
}

describe('AccessPolicy', () => {
    const authz = { isToolAllowed: jest.fn(async (t, roles) => roles.includes('agent') && t === 'billing__getInvoice'), isSkillAllowed: jest.fn(async (s, roles) => roles.includes('agent') && s === 'debtor__summary') };

    test('tools: role grants, credential scopes and the external adapter', async () => {
        const external = { require: jest.fn(async () => {}) };
        const p = new AccessPolicy({ authorizationService: authz, externalAuthorization: external });
        await p.requireTool('billing__getInvoice', { origin: { roles: ['agent'] } });
        expect(external.require).toHaveBeenCalledWith('tool.call', 'billing__getInvoice', expect.anything(), 'TOOL_FORBIDDEN');
        await expect(p.requireTool('billing__getInvoice', { origin: { roles: ['viewer'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_FORBIDDEN' });
        await expect(p.requireTool('billing__getInvoice', { origin: { roles: ['agent'], scopes: { tools: ['crm__*'] } } })).rejects.toMatchObject({ httpStatus: 403, code: 'CREDENTIAL_SCOPE_DENIED' });
    });

    test('skills', async () => {
        const p = new AccessPolicy({ authorizationService: authz });
        await p.requireSkill('debtor', 'summary', { origin: { roles: ['agent'] } });
        await expect(p.requireSkill('debtor', 'waive', { origin: { roles: ['agent'] } })).rejects.toMatchObject({ code: 'SKILL_FORBIDDEN' });
    });
});

describe('McpGateway / AgentGateway enforce authorization without the facade', () => {
    test('McpGateway built with McpGatewayBuilder refuses a tool the role is not granted', async () => {
        const gf = factory();
        const gw = await new McpGatewayBuilder().build({ factory: gf });
        gw._mcpRepository = toolRepo();
        await expect(gw.callTool('billing__deleteInvoice', {}, { origin: { roles: ['agent'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_FORBIDDEN' });
        await expect(gw.callTool('billing__getInvoice', {}, { origin: { roles: [] } })).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
        // Granted: passes authorization and fails later (no connection) — not with 403.
        await expect(gw.callTool('billing__getInvoice', {}, { origin: { roles: ['agent'] } })).rejects.toThrow(/Connection "billing" not found/);
    });

    test('AgentGateway built with AgentGatewayBuilder refuses a skill the role is not granted', async () => {
        const gf = factory();
        const gw = await new AgentGatewayBuilder().build({ factory: gf });
        const payload = (skill) => ({ message: { role: 'user', parts: [], metadata: { skill } } });
        await expect(gw.sendTask('debtor', payload('waive'), { origin: { roles: ['agent'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'SKILL_FORBIDDEN' });
        // Granted: fails later because the agent is not registered.
        await expect(gw.sendTask('debtor', payload('summary'), { origin: { roles: ['agent'] } })).rejects.not.toMatchObject({ code: 'SKILL_FORBIDDEN' });
    });

    test('a gateway constructed by hand without a policy fails closed; only the Symbol skips the check', async () => {
        const gw = new McpGateway({ get: jest.fn() }, toolRepo(), {});
        await expect(gw.callTool('billing__getInvoice', {}, { origin: { roles: ['agent'] } })).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
        await expect(gw.callTool('billing__getInvoice', {}, { origin: { roles: ['agent'] } }, { authorized: true })).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
        await expect(gw.callTool('billing__getInvoice', {}, {}, { authorized: PREAUTHORIZED })).rejects.not.toMatchObject({ code: 'TOOL_FORBIDDEN' });
        const ag = new AgentGateway({ get: jest.fn() }, { get: jest.fn() });
        await expect(ag.sendTask('debtor', { message: { metadata: { skill: 'summary' } } }, {})).rejects.toMatchObject({ code: 'SKILL_FORBIDDEN' });
    });
});
