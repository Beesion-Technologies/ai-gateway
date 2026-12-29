// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ToolLimitGuard = require('./ToolLimitGuard');
const McpGateway = require('../McpGateway');
const CallerDirectory = require('../../helper/CallerDirectory');
const MemoryTokenBucketStore = require('../../../infraestructure/output/repository/ratelimit/MemoryTokenBucketStore');
const MemoryCounterStore = require('../../../infraestructure/output/repository/counter/MemoryCounterStore');

const ACCOUNTS = { ana: { id: 'acc-1', tenantId: 'acme' }, beto: { id: 'acc-2', tenantId: 'acme' }, carla: { id: 'acc-3', tenantId: 'globex' } };
const md = (username, extra = {}) => ({ origin: { username, ...extra } });

function guard(rules, { now = () => Date.UTC(2026, 10, 20, 10, 30), failMode, bucketStore, counterStore } = {}) {
    const clock = { t: now() };
    const tick = () => clock.t;
    const telemetry = { recordMetric: jest.fn() };
    const g = new ToolLimitGuard({
        rules: ToolLimitGuard.normalize(rules),
        bucketStore: bucketStore ?? new MemoryTokenBucketStore({ now: tick }),
        counterStore: counterStore ?? new MemoryCounterStore({ now: tick }),
        callerDirectory: new CallerDirectory({ accountService: { getByUsername: async (u) => ACCOUNTS[u] ?? null } }),
        telemetry, failMode, now: tick,
    });
    return { g, clock, telemetry };
}

const call = (g, tool, username, connection = 'crm') => g.check({ tool, connection }, md(username));

describe('ToolLimitGuard.normalize', () => {
    test('validates rules', () => {
        expect(() => ToolLimitGuard.normalize([{ scope: 'planet', rpm: 1 }])).toThrow(/scope/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user' }])).toThrow(/rpm, or limit \+ window/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user', rpm: 5, limit: 3, window: 'day' }])).toThrow(/rpm, or limit/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user', limit: 3 }])).toThrow(/window/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user', limit: 3, window: 'total' }])).toThrow(/window/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user', rpm: 0 }])).toThrow(/rpm/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'global', id: 'x', rpm: 1 }])).toThrow(/global/);
        expect(() => ToolLimitGuard.normalize([{ scope: 'user', rpm: 1, tools: [] }])).toThrow(/tools/);
        expect(() => ToolLimitGuard.normalize({})).toThrow(/list/);
    });

    test('a rule key is stable across reorderings', () => {
        const a = { tools: ['crm__*'], scope: 'user', rpm: 2 };
        const b = { tools: ['sms__send'], scope: 'tenant', limit: 5, window: 'day' };
        const [k1] = ToolLimitGuard.normalize([a, b]).map(r => r.key);
        const [, k2] = ToolLimitGuard.normalize([b, a]).map(r => r.key);
        expect(k1).toBe(k2);
    });
});

describe('ToolLimitGuard rate (rpm)', () => {
    test('per user: the bucket empties, 429 TOOL_RATE_LIMITED with Retry-After; other users unaffected', async () => {
        const { g, telemetry } = guard([{ tools: ['crm__*'], scope: 'user', rpm: 2 }]);
        await call(g, 'crm__find', 'ana');
        await call(g, 'crm__update', 'ana'); // shared by every tool the rule matches
        const err = await call(g, 'crm__find', 'ana').catch(e => e);
        expect(err).toMatchObject({ httpStatus: 429, code: 'TOOL_RATE_LIMITED' });
        expect(Number(err.headers['Retry-After'])).toBeGreaterThan(0);
        expect(err.message).toMatch(/crm__find.*2 calls per minute for user "ana"/);
        expect(telemetry.recordMetric).toHaveBeenCalledWith('tool.limited', 1, { toolName: 'crm__find', scope_type: 'user', type: 'rate' });
        await expect(call(g, 'crm__find', 'beto')).resolves.toBeUndefined();
    });

    test('tools that do not match are not limited; buckets refill over time', async () => {
        const { g, clock } = guard([{ tools: ['crm__*'], scope: 'user', rpm: 1 }]);
        await call(g, 'crm__find', 'ana');
        await expect(call(g, 'sms__send', 'ana', 'sms')).resolves.toBeUndefined();
        await expect(call(g, 'crm__find', 'ana')).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
        clock.t += 60000;
        await expect(call(g, 'crm__find', 'ana')).resolves.toBeUndefined();
    });

    test('perTool: one bucket per tool', async () => {
        const { g } = guard([{ scope: 'user', rpm: 1, perTool: true }]);
        await call(g, 'crm__find', 'ana');
        await expect(call(g, 'crm__update', 'ana')).resolves.toBeUndefined();
        await expect(call(g, 'crm__find', 'ana')).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
    });

    test('connections selector and tenant scope', async () => {
        const { g } = guard([{ connections: ['crm'], scope: 'tenant', rpm: 2 }]);
        await call(g, 'crm__find', 'ana');
        await call(g, 'crm__find', 'beto'); // same tenant acme
        await expect(call(g, 'crm__find', 'ana')).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
        await expect(call(g, 'crm__find', 'carla')).resolves.toBeUndefined(); // globex
        await expect(call(g, 'other__x', 'ana', 'other')).resolves.toBeUndefined();
    });

    test('an id rule overrides the generic one for that consumer', async () => {
        const { g } = guard([{ tools: ['crm__*'], scope: 'user', rpm: 1 }, { tools: ['crm__*'], scope: 'user', id: 'ana', rpm: 3 }]);
        for (let i = 0; i < 3; i++) await call(g, 'crm__find', 'ana');
        await expect(call(g, 'crm__find', 'ana')).rejects.toBeDefined();
        await call(g, 'crm__find', 'beto');
        await expect(call(g, 'crm__find', 'beto')).rejects.toBeDefined();
    });

    test('credential scope uses origin.credentialId; a caller without one is not limited by it', async () => {
        const { g } = guard([{ scope: 'credential', rpm: 1 }]);
        await g.check({ tool: 't', connection: 'c' }, md('ana', { credentialId: 'key-1' }));
        await expect(g.check({ tool: 't', connection: 'c' }, md('ana', { credentialId: 'key-1' }))).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
        await expect(g.check({ tool: 't', connection: 'c' }, md('ana'))).resolves.toBeUndefined();
    });
});

describe('ToolLimitGuard quota (limit + window)', () => {
    test('per tenant per day: over the limit → 429 TOOL_QUOTA_EXCEEDED until the window ends', async () => {
        const { g, clock } = guard([{ tools: ['sms__send'], scope: 'tenant', limit: 2, window: 'day' }]);
        await call(g, 'sms__send', 'ana', 'sms');
        await call(g, 'sms__send', 'beto', 'sms');
        const err = await call(g, 'sms__send', 'ana', 'sms').catch(e => e);
        expect(err).toMatchObject({ httpStatus: 429, code: 'TOOL_QUOTA_EXCEEDED', details: { window: 'day', limit: 2 } });
        // 10:30 UTC → the day ends in 13.5 h
        expect(Number(err.headers['Retry-After'])).toBe(13.5 * 3600);
        await expect(call(g, 'sms__send', 'carla', 'sms')).resolves.toBeUndefined();
        clock.t = Date.UTC(2026, 10, 21, 0, 0, 1);
        await expect(call(g, 'sms__send', 'ana', 'sms')).resolves.toBeUndefined();
    });

    test('a rate rejection does not spend quota', async () => {
        const { g } = guard([
            { tools: ['sms__send'], scope: 'user', rpm: 1 },
            { tools: ['sms__send'], scope: 'user', limit: 2, window: 'day' },
        ]);
        await call(g, 'sms__send', 'ana', 'sms');
        await expect(call(g, 'sms__send', 'ana', 'sms')).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
        // the rejected call did not count: one more fits in the quota once the bucket refills
        const { counterStore } = { counterStore: g._counterStore };
        const keys = [...counterStore._values.keys()];
        expect(await counterStore.get(keys)).toEqual([1]);
    });
});

describe('ToolLimitGuard failMode', () => {
    const broken = { take: async () => { throw new Error('redis down'); }, adjust: async () => 0 };

    test('open (default): a store failure lets the call through', async () => {
        const { g, telemetry } = guard([{ scope: 'user', rpm: 1 }], { bucketStore: broken });
        await expect(call(g, 't', 'ana')).resolves.toBeUndefined();
        expect(telemetry.recordMetric).toHaveBeenCalledWith('tool.limit_store_errors', 1, {});
    });

    test('closed: 503 TOOL_LIMITS_UNAVAILABLE', async () => {
        const { g } = guard([{ scope: 'user', rpm: 1 }], { bucketStore: broken, failMode: 'closed' });
        await expect(call(g, 't', 'ana')).rejects.toMatchObject({ httpStatus: 503, code: 'TOOL_LIMITS_UNAVAILABLE' });
    });
});

describe('McpGateway.callTool with tool limits', () => {
    function setup(rules) {
        const client = { callTool: jest.fn(async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false })) };
        const connectionService = { getConnection: jest.fn(async () => ({ name: 'crm', prefix: 'crm__' })), getClient: jest.fn(async () => client) };
        const mcpRepository = { getTool: jest.fn(async (name) => ({ name, annotations: { connection: 'crm' }, inputSchema: {} })) };
        const gateway = new McpGateway(connectionService, mcpRepository, {});
        gateway.setAccessPolicy(false); // RBAC covered by AccessPolicy tests
        gateway.setToolLimits(guard(rules).g);
        return { gateway, client };
    }

    test('a refused call never reaches the MCP server', async () => {
        const { gateway, client } = setup([{ tools: ['crm__*'], scope: 'user', rpm: 1 }]);
        await gateway.callTool('crm__find', {}, md('ana'));
        await expect(gateway.callTool('crm__find', {}, md('ana'))).rejects.toMatchObject({ httpStatus: 429, code: 'TOOL_RATE_LIMITED' });
        expect(client.callTool).toHaveBeenCalledTimes(1);
    });

    test('the connection of the tool is used for `connections` rules', async () => {
        const { gateway } = setup([{ connections: ['crm'], scope: 'global', rpm: 1 }]);
        await gateway.callTool('crm__find', {}, md('ana'));
        await expect(gateway.callTool('crm__other', {}, md('beto'))).rejects.toMatchObject({ code: 'TOOL_RATE_LIMITED' });
    });
});
