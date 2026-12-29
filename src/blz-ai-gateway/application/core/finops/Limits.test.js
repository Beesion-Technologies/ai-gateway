// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Limit = require('./Limit');
const LimitService = require('./LimitService');
const AdmissionStage = require('./AdmissionStage');
const PriceCatalog = require('./PriceCatalog');
const CostStage = require('./CostStage');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const CallerDirectory = require('../../helper/CallerDirectory');
const MemoryLimitRepository = require('../../../infraestructure/output/repository/limit/MemoryLimitRepository');
const MemoryCounterStore = require('../../../infraestructure/output/repository/counter/MemoryCounterStore');
const RedisCounterStore = require('../../../infraestructure/output/repository/counter/RedisCounterStore');

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('Limit', () => {
    const base = { id: 'l1', scope: { type: 'tenant' }, metric: 'cost', window: 'month', limit: 1000 };

    test('normalizes and validates', () => {
        expect(Limit.normalize(base)).toMatchObject({ id: 'l1', scope: { type: 'tenant', id: null }, action: 'reject', enabled: true, softLimitPct: null, models: null });
        expect(() => Limit.normalize({ ...base, id: 'bad id' })).toThrow(/"id"/);
        expect(() => Limit.normalize({ ...base, scope: { type: 'planet' } })).toThrow(/scope.type/);
        expect(() => Limit.normalize({ ...base, scope: { type: 'global', id: 'x' } })).toThrow(/global/);
        expect(() => Limit.normalize({ ...base, limit: 1.5 })).toThrow(/integer/);
        expect(() => Limit.normalize({ ...base, action: 'downgrade' })).toThrow(/downgradeTo/);
        expect(() => Limit.normalize({ ...base, softLimitPct: 100 })).toThrow(/softLimitPct/);
        expect(() => Limit.normalize({ ...base, models: [] })).toThrow(/models/);
    });

    test('scope values: per-tenant (no id), fixed id, global, unknown identity', () => {
        const who = { tenantId: 'acme', username: 'jdoe' };
        expect(Limit.scopeValue(Limit.normalize(base), who)).toBe('acme');
        expect(Limit.scopeValue(Limit.normalize({ ...base, scope: { type: 'tenant', id: 'other' } }), who)).toBeNull();
        expect(Limit.scopeValue(Limit.normalize({ ...base, scope: { type: 'global' } }), who)).toBe('*');
        expect(Limit.scopeValue(Limit.normalize({ ...base, scope: { type: 'account' } }), who)).toBeNull();
    });

    test('model patterns and calendar windows (UTC)', () => {
        const l = Limit.normalize({ ...base, models: ['claude-opus%'] });
        expect(Limit.matchesModel(l, 'claude-opus-4-6')).toBe(true);
        expect(Limit.matchesModel(l, 'claude-haiku-4-5')).toBe(false);
        const at = Date.parse('2026-11-19T13:45:10Z');
        expect(Limit.window('month', at)).toEqual({ id: '202611', endMs: Date.parse('2026-12-01T00:00:00Z') });
        expect(Limit.window('day', at)).toEqual({ id: '20261119', endMs: Date.parse('2026-11-20T00:00:00Z') });
        expect(Limit.window('minute', at).endMs).toBe(Date.parse('2026-11-19T13:46:00Z'));
        expect(Limit.window('total', at)).toEqual({ id: 'total', endMs: null });
    });
});

describe('MemoryCounterStore', () => {
    test('reserve is all-or-nothing; limits only on entries that have one', async () => {
        const store = new MemoryCounterStore();
        expect(await store.reserve([{ key: 'a', amount: 5, limit: 10 }, { key: 'b', amount: 5 }])).toEqual({ ok: true, values: [5, 5] });
        expect(await store.reserve([{ key: 'b', amount: 100 }, { key: 'a', amount: 6, limit: 10 }])).toEqual({ ok: false, index: 1, current: 5 });
        expect(await store.get(['a', 'b'])).toEqual([5, 5]);
        expect(await store.incrBy('a', -2)).toBe(3);
        expect(await store.setOnce('f')).toBe(true);
        expect(await store.setOnce('f')).toBe(false);
    });

    test('keys expire with their TTL', async () => {
        let now = 0;
        const store = new MemoryCounterStore({ now: () => now });
        await store.incrBy('k', 3, 10);
        now = 9000; expect((await store.get(['k']))[0]).toBe(3);
        now = 10001; expect((await store.get(['k']))[0]).toBe(0);
    });
});

describe('RedisCounterStore', () => {
    test('reserves per key through the Lua script and gives back earlier keys when a later one is over', async () => {
        const values = { a: 0, b: 8 };
        const client = {
            defineCommand: jest.fn(),
            blzReserve: jest.fn(async (key, amount, limit) => {
                if (limit >= 0 && values[key] + amount > limit) return [0, values[key]];
                values[key] += amount; return [1, values[key]];
            }),
            incrby: jest.fn(async (key, amount) => { values[key] += amount; return values[key]; }),
        };
        const store = new RedisCounterStore({ client });
        expect(client.defineCommand).toHaveBeenCalledWith('blzReserve', expect.objectContaining({ numberOfKeys: 1 }));
        const result = await store.reserve([{ key: 'a', amount: 3, limit: 10 }, { key: 'b', amount: 5, limit: 10 }]);
        expect(result).toEqual({ ok: false, index: 1, current: 8 });
        expect(values).toEqual({ a: 0, b: 8 }); // 'a' given back
    });
});

// ─── End to end through the pipeline ────────────────────────────────────────

function provider() {
    const p = new LlmProvider();
    p.register({
        id: 'Acme',
        card: { models: [
            { id: 'big', default: true, price: { input: 10, output: 30 } },
            { id: 'small', price: { input: 1, output: 2 } },
        ] },
        send: jest.fn(async (_k, req) => ({ message: `ok from ${req.llm.model}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 0, total: 150 }, latency: 1 })),
    });
    return p;
}

async function setup(limits, { failMode = 'open', counterStore = new MemoryCounterStore() } = {}) {
    const llmProvider = provider();
    const limitService = await new LimitService({ repository: new MemoryLimitRepository(), counterStore, seed: limits }).init();
    const priceCatalog = await new PriceCatalog({ llmProvider }).init();
    const accountService = { getByUsername: jest.fn(async (u) => (u === 'jdoe' ? { id: 'acc-1', tenantId: 'acme' } : null)) };
    const events = [];
    const stage = new AdmissionStage({
        limitService, callerDirectory: new CallerDirectory({ accountService }), priceCatalog, llmProvider,
        eventBus: { emit: (e, c) => events.push({ e, c }) }, failMode,
    });
    const pipeline = new LlmCallPipeline({
        llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') },
        stages: [new CostStage(priceCatalog), stage],
    });
    const call = (model = 'big', username = 'jdoe') => pipeline.execute({ llm: { id: 'Acme', model, maxTokens: 100 }, messages: [{ role: 'user', content: 'hola' }] }, { origin: { username } });
    return { pipeline, call, limitService, counterStore, events, llmProvider, stage };
}

describe('AdmissionStage', () => {
    test('utilization gauge: per limit for tenant/global scopes, not for user scopes; updated on reject', async () => {
        const { call, stage } = await setup([
            { id: 'acme-budget', scope: { type: 'tenant', id: 'acme' }, metric: 'cost', window: 'month', limit: 100000 },
            { id: 'all-requests', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 4 },
            { id: 'per-user', scope: { type: 'user' }, metric: 'requests', window: 'day', limit: 100 },
        ]);
        await call();
        const byId = () => Object.fromEntries(stage.utilizations().map(u => [u.attrs.limit_id, u]));
        expect(byId()['acme-budget']).toMatchObject({ value: 0.025, attrs: { scope_type: 'tenant', tenant: 'acme', metric: 'cost', window: 'month' } });
        expect(byId()['all-requests'].value).toBe(0.25);
        expect(byId()['per-user']).toBeUndefined(); // user scopes would explode the series
        await call(); await call(); await call();
        await call().catch(() => {}); // rejected at 4/4
        expect(byId()['all-requests'].value).toBe(1);
    });

    test('a request quota rejects with 429 QUOTA_EXCEEDED and Retry-After, before the provider', async () => {
        const { call, llmProvider, events } = await setup([{ id: 'two-a-day', scope: { type: 'user' }, metric: 'requests', window: 'day', limit: 2 }]);
        await call(); await call();
        const err = await call().catch(e => e);
        expect(err).toMatchObject({ httpStatus: 429, code: 'QUOTA_EXCEEDED', details: { limitId: 'two-a-day', current: 2, limit: 2 } });
        expect(Number(err.headers['Retry-After'])).toBeGreaterThan(0);
        expect(llmProvider.adapters.get('Acme').send).toHaveBeenCalledTimes(2);
        expect(events.map(e => e.e)).toContain('gateway.finops.exceeded');
        // other users have their own counter (scope without id = each user)
        await expect(call('big', 'someone-else')).resolves.toBeDefined();
    });

    test('a tenant budget reserves an estimate, reconciles to the real cost, rejects with 402 when over', async () => {
        // real cost of one call to big: 100×10 + 50×30 = 2500 micro-USD; estimate: 4 tokens in + 100 out → 40 + 3000 = 3040
        const { call, limitService, counterStore } = await setup([{ id: 'acme-budget', scope: { type: 'tenant', id: 'acme' }, metric: 'cost', window: 'month', limit: 6000, softLimitPct: 50 }]);
        await call();
        const status = await limitService.status('acme-budget');
        expect(status).toMatchObject({ scopeValue: 'acme', current: 2500, remaining: 3500 });
        await call(); // 5000
        const err = await call().catch(e => e); // 5000 + 3040 > 6000
        expect(err).toMatchObject({ httpStatus: 402, code: 'BUDGET_EXCEEDED' });
        expect((await counterStore.get([limitService.counterKey((await limitService.get('acme-budget')), 'acme').key]))[0]).toBe(5000);
    });

    test('soft and hard thresholds fire once per window', async () => {
        const { call, events } = await setup([{ id: 'alert-only', scope: { type: 'global' }, metric: 'tokens', window: 'day', limit: 300, softLimitPct: 50, action: 'alert' }]);
        await call(); await call(); await call(); // 150 per call → 150 (soft), 300 (hard), 450
        const thresholds = events.filter(e => e.e === 'gateway.finops.threshold').map(e => e.c.level);
        expect(thresholds).toEqual(['soft', 'hard']);
    });

    test('a downgrade limit switches the model instead of rejecting', async () => {
        const { call, events } = await setup([{ id: 'opus-cap', scope: { type: 'user' }, metric: 'requests', window: 'day', limit: 1, action: 'downgrade', downgradeTo: 'small', models: ['big'] }]);
        expect((await call()).response.message).toBe('ok from big');
        const second = await call();
        expect(second.response.message).toBe('ok from small');
        expect(second.context).toMatchObject({ model: 'small', requestedModel: 'big', downgradedFrom: 'big', costMicroUsd: 100 * 1 + 50 * 2 });
        expect(events.map(e => e.e)).toContain('gateway.finops.downgraded');
    });

    test('a failed call gives its reservation back', async () => {
        const { pipeline, limitService } = await setup([{ id: 'q', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 5 }]);
        pipeline._llmProvider = { send: jest.fn(async () => { throw Object.assign(new Error('down'), { httpStatus: 502 }); }) };
        await expect(pipeline.execute({ llm: { id: 'Acme', model: 'big' }, messages: [] }, { origin: { username: 'jdoe' } })).rejects.toThrow('down');
        await new Promise(r => setImmediate(r));
        expect((await limitService.status('q')).current).toBe(0);
    });

    test('counter store down: failMode open lets the call through, closed answers 503', async () => {
        const broken = new MemoryCounterStore();
        broken.reserve = jest.fn(async () => { throw new Error('redis down'); });
        const limit = [{ id: 'q', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 5 }];
        await expect((await setup(limit, { counterStore: broken })).call()).resolves.toBeDefined();
        await expect((await setup(limit, { counterStore: broken, failMode: 'closed' })).call()).rejects.toMatchObject({ httpStatus: 503, code: 'LIMITS_UNAVAILABLE' });
    });

    test('the caller identity (tenant/account) is set on the context for the usage record', async () => {
        const { call } = await setup([{ id: 'q', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 5 }]);
        expect((await call()).context.caller).toMatchObject({ username: 'jdoe', accountId: 'acc-1', tenantId: 'acme' });
    });
});

describe('Task budgets (scope task)', () => {
    const budget = { id: 'task-cap', scope: { type: 'task' }, metric: 'cost', window: 'total', limit: 6000, agents: ['debtor%'] };

    test('validation: task scope needs window total and no id', () => {
        expect(() => Limit.normalize({ ...budget, window: 'day' })).toThrow(/window "total"/);
        expect(() => Limit.normalize({ ...budget, scope: { type: 'task', id: 't1' } })).toThrow(/no id/);
        expect(Limit.normalize(budget).agents).toEqual(['debtor%']);
    });

    async function taskSetup(limits) {
        const env = await setup(limits);
        const turn = (taskId, rootTaskId, agentName = 'debtorAgent') => env.pipeline.execute(
            { llm: { id: 'Acme', model: 'big', maxTokens: 100 }, messages: [{ role: 'user', content: 'hola' }] },
            { origin: { username: 'jdoe' } },
            { route: 'a2a.turn', taskId, rootTaskId, agentName });
        return { ...env, turn };
    }

    test('turns of a task and of its delegated sub-tasks add up on the root task', async () => {
        // each turn costs 2500 (real); estimate 3040 → third turn over 6000
        const { turn, limitService } = await taskSetup([budget]);
        await turn('root', 'root');
        await turn('child', 'root');           // sub-task: same root
        const err = await turn('root', 'root').catch(e => e);
        expect(err).toMatchObject({ httpStatus: 402, code: 'TASK_BUDGET_EXCEEDED', details: { rootTaskId: 'root', current: 5000, limit: 6000 } });
        expect(err.headers['Retry-After']).toBeUndefined();
        await expect(turn('other', 'other')).resolves.toBeDefined(); // another tree, its own budget
        const key = limitService.counterKey(await limitService.get('task-cap'), 'root').key;
        expect(key).toContain('lim:task-cap:root:total');
        expect(limitService.counterKey(await limitService.get('task-cap'), 'root').ttlSeconds).toBeGreaterThan(0);
    });

    test('agents filter: other agents and non-agent calls are not capped', async () => {
        const { turn, call } = await taskSetup([{ ...budget, limit: 1 }]);
        await expect(turn('t1', 't1', 'salesAgent')).resolves.toBeDefined();
        await expect(call()).resolves.toBeDefined(); // /llm/call has no task
        await expect(turn('t2', 't2', 'debtorAgent')).rejects.toMatchObject({ code: 'TASK_BUDGET_EXCEEDED' });
    });
});

describe('AdmissionStage without limits', () => {
    test('only identifies the caller (tenant/account) — never rejects, cost metric gets the tenant label', async () => {
        const llmProvider = provider();
        const priceCatalog = await new PriceCatalog({ llmProvider }).init();
        const telemetry = { recordMetric: jest.fn() };
        const accountService = { getByUsername: jest.fn(async () => ({ id: 'acc-1', tenantId: 'acme' })) };
        const pipeline = new LlmCallPipeline({
            llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') },
            stages: [new CostStage(priceCatalog, telemetry), new AdmissionStage({ limitService: null, callerDirectory: new CallerDirectory({ accountService }) })],
        });
        const { context } = await pipeline.execute({ llm: { id: 'Acme', model: 'big' }, messages: [{ role: 'user', content: 'hola' }] }, { origin: { username: 'jdoe' } });
        expect(context.caller).toMatchObject({ tenantId: 'acme', accountId: 'acc-1' });
        expect(telemetry.recordMetric).toHaveBeenCalledWith('llm.cost', expect.any(Number), expect.objectContaining({ tenant: 'acme' }));
    });
});

describe('LimitService', () => {
    test('config seed only creates missing limits; API edits win; admin roles; status needs scopeId for per-x limits', async () => {
        const repository = new MemoryLimitRepository();
        await repository.save({ id: 'kept', scope: { type: 'global', id: null }, metric: 'requests', window: 'day', limit: 99, action: 'reject', enabled: true });
        const service = await new LimitService({
            repository, counterStore: new MemoryCounterStore(), adminRoles: ['finops'],
            seed: [{ id: 'kept', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 1 }, { id: 'new', scope: { type: 'user' }, metric: 'tokens', window: 'hour', limit: 10 }],
        }).init();
        expect((await service.get('kept')).limit).toBe(99);
        expect((await service.get('new')).updatedBy).toBe('config');
        await expect(service.save('x', { scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 1 }, { origin: { roles: [] } })).rejects.toMatchObject({ httpStatus: 403 });
        await service.save('x', { scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 1 }, { origin: { roles: ['finops'], username: 'fin' } });
        expect((await service.list()).map(l => l.id)).toEqual(['kept', 'new', 'x']);
        await expect(service.status('new')).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.status('new', 'jdoe')).resolves.toMatchObject({ current: 0, remaining: 10 });
        await expect(service.delete('nope', { origin: { roles: ['finops'] } })).rejects.toMatchObject({ httpStatus: 404 });
    });

    test('an invalid limit in config fails init', async () => {
        await expect(new LimitService({ repository: new MemoryLimitRepository(), counterStore: new MemoryCounterStore(), seed: [{ id: 'bad' }] }).init()).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
    });
});
