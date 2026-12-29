// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const RateLimitRule = require('./RateLimitRule');
const RateLimitStage = require('./RateLimitStage');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const CallerDirectory = require('../../helper/CallerDirectory');
const TokenEstimate = require('../../helper/TokenEstimate');
const MemoryTokenBucketStore = require('../../../infraestructure/output/repository/ratelimit/MemoryTokenBucketStore');
const GatewayFactory = require('../../../infraestructure/build/GatewayFactory');
const Helpers = require('@blazedpath/commons').Helpers;

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('RateLimitRule', () => {
    test('validates rules', () => {
        expect(RateLimitRule.normalize([{ scope: 'tenant', rpm: 10 }])).toEqual([{ scope: 'tenant', id: null, rpm: 10, tpm: null }]);
        expect(() => RateLimitRule.normalize([{ scope: 'planet', rpm: 1 }])).toThrow(/scope/);
        expect(() => RateLimitRule.normalize([{ scope: 'user' }])).toThrow(/rpm and\/or tpm/);
        expect(() => RateLimitRule.normalize([{ scope: 'user', rpm: 0 }])).toThrow(/positive integer/);
        expect(() => RateLimitRule.normalize([{ scope: 'global', id: 'x', rpm: 1 }])).toThrow(/global/);
        expect(() => RateLimitRule.normalize({})).toThrow(/list/);
    });

    test('per scope, the caller\'s own override wins over the generic rule', () => {
        const rules = RateLimitRule.normalize([
            { scope: 'tenant', rpm: 10 }, { scope: 'tenant', id: 'acme', rpm: 99 }, { scope: 'user', rpm: 5 }, { scope: 'global', rpm: 1000 },
        ]);
        const forAcme = RateLimitRule.applicable(rules, { tenantId: 'acme', username: 'jdoe' });
        expect(forAcme.map(a => `${a.rule.scope}:${a.rule.rpm}:${a.scopeValue}`)).toEqual(['global:1000:*', 'tenant:99:acme', 'user:5:jdoe']);
        expect(RateLimitRule.applicable(rules, { tenantId: 'other' }).find(a => a.rule.scope === 'tenant').rule.rpm).toBe(10);
        expect(RateLimitRule.applicable(rules, {}).map(a => a.rule.scope)).toEqual(['global']); // unknown identity: no per-x bucket
    });
});

describe('MemoryTokenBucketStore', () => {
    test('burst up to capacity, then refills continuously', async () => {
        let now = 0;
        const store = new MemoryTokenBucketStore({ now: () => now });
        const e = { key: 'k', capacity: 2, refillPerSecond: 1, cost: 1 };
        expect((await store.take([e])).ok).toBe(true);
        expect((await store.take([e])).ok).toBe(true);
        expect(await store.take([e])).toEqual({ ok: false, index: 0, remaining: 0, retryAfterMs: 1000 });
        now = 1000;
        expect((await store.take([e])).ok).toBe(true);
    });

    test('a full bucket admits one call costing more than its capacity; then it is negative', async () => {
        const store = new MemoryTokenBucketStore({ now: () => 0 });
        const big = { key: 't', capacity: 100, refillPerSecond: 10, cost: 500 };
        expect(await store.take([big])).toEqual({ ok: true, remaining: [-400] });
        expect((await store.take([{ ...big, cost: 1 }])).ok).toBe(false);
    });

    test('all or nothing across buckets; adjust reconciles', async () => {
        const store = new MemoryTokenBucketStore({ now: () => 0 });
        const a = { key: 'a', capacity: 10, refillPerSecond: 1, cost: 5 };
        const b = { key: 'b', capacity: 1, refillPerSecond: 1, cost: 1 };
        await store.take([b]);
        expect((await store.take([a, b])).ok).toBe(false);
        expect(await store.adjust(a, 0)).toBe(10); // a untouched
        await store.take([a]);
        expect(await store.adjust(a, 3)).toBe(8);
        expect(await store.adjust(a, 100)).toBe(10); // capped
    });
});

// ─── Through the pipeline ───────────────────────────────────────────────────

function pipelineWith(rules, { store = new MemoryTokenBucketStore(), failMode, usage = { inputTokens: 10, outputTokens: 10 } } = {}) {
    const llmProvider = new LlmProvider();
    llmProvider.register({
        id: 'Acme', card: { models: [{ id: 'm', default: true }] },
        send: jest.fn(async () => ({ message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { cacheWriteTokens: 0, cacheReadTokens: 0, ...usage, total: 0 }, latency: 1 })),
    });
    const accountService = { getByUsername: jest.fn(async (u) => ({ id: `acc-${u}`, tenantId: u === 'other' ? 'beta' : 'acme' })) };
    const stage = new RateLimitStage({ rules: RateLimitRule.normalize(rules), bucketStore: store, callerDirectory: new CallerDirectory({ accountService }), failMode });
    const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, stages: [stage] });
    const call = (username = 'jdoe', maxTokens = 50) => pipeline.execute({ llm: { id: 'Acme', model: 'm', maxTokens }, messages: [{ role: 'user', content: 'hola' }] }, { origin: { username } });
    return { call, store, llmProvider };
}

describe('RateLimitStage', () => {
    test('rpm: 429 RATE_LIMIT_EXCEEDED with OpenAI-style headers, before the provider', async () => {
        const { call, llmProvider } = pipelineWith([{ scope: 'user', rpm: 2 }]);
        await call(); await call();
        const err = await call().catch(e => e);
        expect(err).toMatchObject({ httpStatus: 429, code: 'RATE_LIMIT_EXCEEDED', details: { scope: 'user', type: 'requests', limit: 2 } });
        expect(err.headers).toMatchObject({ 'x-ratelimit-limit-requests': '2', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '30s', 'Retry-After': '30' });
        expect(llmProvider.adapters.get('Acme').send).toHaveBeenCalledTimes(2);
        await expect(call('someone-else')).resolves.toBeDefined(); // own bucket
    });

    test('tenant override and buckets shared by the tenant\'s users', async () => {
        const { call } = pipelineWith([{ scope: 'tenant', rpm: 100 }, { scope: 'tenant', id: 'acme', rpm: 1 }]);
        await call('jdoe');
        await expect(call('ana')).rejects.toMatchObject({ details: { scope: 'tenant' } }); // same tenant acme
        await expect(call('other')).resolves.toBeDefined(); // tenant beta → generic rule
    });

    test('tpm: reserves the estimate and reconciles to the real tokens', async () => {
        const store = new MemoryTokenBucketStore({ now: () => 0 });
        const { call } = pipelineWith([{ scope: 'user', tpm: 200 }], { store, usage: { inputTokens: 30, outputTokens: 20 } });
        const estimate = TokenEstimate.of({ messages: [{ role: 'user', content: 'hola' }], llm: { maxTokens: 50 } }).totalTokens;
        expect(estimate).toBeGreaterThan(50);
        await call();
        expect(await store.adjust({ key: 'gw:ratelimit:user:jdoe:tpm', capacity: 200, refillPerSecond: 200 / 60 }, 0)).toBe(150); // 200 - 50 real
        await call(); await call();       // 100, 50 left
        const err = await call().catch(e => e); // estimate > 50 left
        expect(err).toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', details: { type: 'tokens' } });
        expect(err.headers['x-ratelimit-limit-tokens']).toBe('200');
    });

    test('a failed call gives the estimated tokens back', async () => {
        const store = new MemoryTokenBucketStore({ now: () => 0 });
        const { call, llmProvider } = pipelineWith([{ scope: 'user', tpm: 1000 }], { store });
        llmProvider.adapters.get('Acme').send.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 400 })); // not retried
        await expect(call()).rejects.toThrow('down');
        await new Promise(r => setImmediate(r));
        expect(await store.adjust({ key: 'gw:ratelimit:user:jdoe:tpm', capacity: 1000, refillPerSecond: 1000 / 60 }, 0)).toBe(1000);
    });

    test('store down: open lets the call through, closed answers 503', async () => {
        const broken = new MemoryTokenBucketStore();
        broken.take = jest.fn(async () => { throw new Error('redis down'); });
        await expect(pipelineWith([{ scope: 'global', rpm: 1 }], { store: broken }).call()).resolves.toBeDefined();
        await expect(pipelineWith([{ scope: 'global', rpm: 1 }], { store: broken, failMode: 'closed' }).call()).rejects.toMatchObject({ httpStatus: 503, code: 'RATE_LIMITS_UNAVAILABLE' });
    });
});

describe('GatewayFactory.buildRateLimits', () => {
    const factory = (cfg) => new GatewayFactory({ config: cfg, helpers: Helpers });

    test('no rules → null; rules without a store → memory with a warning; redis needs prefix', () => {
        expect(factory({}).buildRateLimits()).toBeNull();
        const built = factory({ rateLimits: { rules: [{ scope: 'user', rpm: 5 }] } }).buildRateLimits();
        expect(built.bucketStore).toBeInstanceOf(MemoryTokenBucketStore);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('rateLimit not configured'));
        expect(() => factory({ rateLimits: { rules: [{ scope: 'user', rpm: 5 }] }, persistence: { usecases: { rateLimit: { adapter: 'redis' } } } }).buildRateLimits()).toThrow(/requires prefix/);
        expect(() => factory({ rateLimits: { rules: [{ scope: 'user' }] } }).buildRateLimits()).toThrow(/rpm and\/or tpm/);
    });
});
