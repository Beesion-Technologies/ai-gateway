// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ToolPolicyEngine = require('./ToolPolicyEngine');
const { getPath, renderArguments, isoDay } = require('./ToolPaths');
const McpGateway = require('../McpGateway');

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: false });

const CONFIG = {
    timeZone: 'UTC',
    rules: [
        { tools: ['debts__get_debt'], sideEffect: 'read', requires: { context: true }, inject: { debtorId: '{{context.debtorId}}' } },
        {
            tools: ['payments__create_*'], sideEffect: 'write', maxCalls: 2, timeoutMs: 50,
            requires: { tools: ['debts__get_debt'] },
            inject: { debtorId: '{{context.debtorId}}' },
            guards: [
                { arg: 'amount', lte: { path: 'results.debts__get_debt.balance' }, message: 'The amount cannot exceed the debt.' },
                { arg: 'date', lte: { today: 10 }, message: 'The date must be within 10 days.' },
                { arg: 'optionId', in: { path: 'results.debts__get_debt.options[].id' } },
            ],
            result: { pick: ['id'] },
        },
        { tools: ['notify__once'], sideEffect: 'write', idempotency: 'once' },
    ],
};
const NOW = new Date('2026-11-20T12:00:00Z');
const scope = (id = 'call-1', context = { debtorId: 'D9' }) => ({ toolScope: { id, context } });

describe('ToolPaths', () => {
    test('paths, flattened lists, templates and days', () => {
        expect(getPath({ a: { b: [{ id: 1 }, { id: 2 }] } }, 'a.b[].id')).toEqual([1, 2]);
        expect(getPath({ a: { b: [{ id: 1 }] } }, 'a.b[0].id')).toBe(1);
        expect(renderArguments({ x: '{{context.n}}', y: 'id-{{context.n}}', z: { byArg: 'ch', sms: 'S', mail: 'M' } }, { context: { n: 5 }, args: { ch: 'mail' } })).toEqual({ x: 5, y: 'id-5', z: 'M' });
        expect(isoDay(10, NOW, 'UTC')).toBe('2026-11-30');
    });
});

describe('ToolPolicyEngine', () => {
    const engine = () => new ToolPolicyEngine(CONFIG, { now: () => NOW });

    test('inject wins over the model, requires, guards, idempotency, pick', async () => {
        const e = engine();
        const invoke = jest.fn(async (args) => (args.amount ? ok({ id: 'P1', secret: 'x' }) : ok({ balance: 300, options: [{ id: 'A' }, { id: 'B' }] })));
        // requires.tools: the debt must be read first
        await expect(e.run({ tool: 'payments__create_promise', args: { amount: 100, date: '2026-11-25', optionId: 'A' }, metadata: scope(), invoke }))
            .rejects.toMatchObject({ httpStatus: 422, code: 'TOOL_POLICY_REJECTED', details: { nothingWasDone: true } });
        await e.run({ tool: 'debts__get_debt', args: { debtorId: 'OTHER' }, metadata: scope(), invoke });
        expect(invoke.mock.calls[0][0]).toEqual({ debtorId: 'D9' }); // the model can't pick another debtor
        // guards
        await expect(e.run({ tool: 'payments__create_promise', args: { amount: 500, date: '2026-12-25', optionId: 'Z' }, metadata: scope(), invoke }))
            .rejects.toMatchObject({ details: { reasons: ['The amount cannot exceed the debt.', 'The date must be within 10 days.', 'optionId: is not an allowed value'] } });
        const first = await e.run({ tool: 'payments__create_promise', args: { amount: 100, date: '2026-11-25', optionId: 'A' }, metadata: scope(), invoke });
        expect(JSON.parse(first.content[0].text)).toEqual({ id: 'P1' });
        // same call again: not executed again
        const again = await e.run({ tool: 'payments__create_promise', args: { amount: 100, date: '2026-11-25', optionId: 'A' }, metadata: scope(), invoke });
        expect(again._meta.gateway.status).toBe('ALREADY_DONE');
        expect(invoke).toHaveBeenCalledTimes(2);
        // another scope (call) has its own state
        await expect(e.run({ tool: 'payments__create_promise', args: { amount: 100, date: '2026-11-25', optionId: 'A' }, metadata: scope('call-2'), invoke })).rejects.toMatchObject({ code: 'TOOL_POLICY_REJECTED' });
    });

    test('maxCalls, once, missing context, a write that times out is UNKNOWN', async () => {
        const e = engine();
        await expect(e.run({ tool: 'debts__get_debt', args: {}, metadata: scope('c', {}), invoke: jest.fn() })).rejects.toMatchObject({ code: 'TOOL_POLICY_REJECTED' });
        const once = jest.fn(async () => ok({ sent: true }));
        await e.run({ tool: 'notify__once', args: { to: 'a' }, metadata: scope(), invoke: once });
        await expect(e.run({ tool: 'notify__once', args: { to: 'b' }, metadata: scope(), invoke: once })).rejects.toMatchObject({ httpStatus: 409, code: 'TOOL_ALREADY_DONE' });
        const slow = new ToolPolicyEngine({ rules: [{ tools: ['w'], sideEffect: 'write', idempotency: 'none', timeoutMs: 20, maxCalls: 1 }, { tools: ['r'], timeoutMs: 20 }] });
        await expect(slow.run({ tool: 'w', args: {}, metadata: scope(), invoke: () => new Promise(() => {}) })).rejects.toMatchObject({ httpStatus: 504, code: 'TOOL_RESULT_UNKNOWN' });
        await expect(slow.run({ tool: 'w', args: {}, metadata: scope(), invoke: jest.fn() })).rejects.toMatchObject({ httpStatus: 429, code: 'TOOL_CALLS_EXHAUSTED' });
        await expect(slow.run({ tool: 'r', args: {}, metadata: scope(), invoke: () => new Promise(() => {}) })).rejects.toMatchObject({ code: 'TOOL_TIMEOUT' });
    });

    test('model schema hides injected arguments; validation; tools without a rule pass', async () => {
        const e = engine();
        expect(e.modelSchema('payments__create_promise', { type: 'object', properties: { debtorId: {}, amount: {} }, required: ['debtorId', 'amount'] }))
            .toEqual({ type: 'object', properties: { amount: {} }, required: ['amount'] });
        const invoke = jest.fn(async () => ok(1));
        await e.run({ tool: 'other__tool', args: { a: 1 }, metadata: {}, invoke });
        expect(invoke).toHaveBeenCalledWith({ a: 1 });
        expect(() => ToolPolicyEngine.normalize({ rules: [{ tools: ['x'], guards: [{ arg: 'a', foo: 1 }] }] })).toThrow(/unknown condition/);
        expect(() => ToolPolicyEngine.normalize({ rules: [{ tools: [] }] })).toThrow(/tools/);
    });

    test('applied by McpGateway.callTool: injected args satisfy the tool schema', async () => {
        const tool = { name: 'debts__get_debt', inputSchema: { type: 'object', properties: { debtorId: { type: 'string' } }, required: ['debtorId'] }, annotations: { connection: 'debts', enabled: true } };
        const gw = new McpGateway({ get: jest.fn() }, { getTool: jest.fn(async () => tool) }, {});
        gw.setAccessPolicy(false);
        gw.setToolPolicies(engine());
        gw.getConnection = jest.fn(async () => ({ name: 'debts', transport: 'http' }));
        gw._client = jest.fn(async () => ({}));
        gw._invokeTool = jest.fn(async (client, conn, name, args) => ok({ balance: 1, args }));
        const r = await gw.callTool('debts__get_debt', {}, scope());
        expect(JSON.parse(r.content[0].text).args).toEqual({ debtorId: 'D9' });
    });
});
