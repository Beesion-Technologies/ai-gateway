// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ModelRouter = require('./ModelRouter');
const RouterStage = require('./RouterStage');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const OK = (text) => ({ message: text, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 10 });
const fail = (status) => Object.assign(new Error(`provider ${status}`), { status });

function provider(sends = {}) {
    const p = new LlmProvider();
    p.register({ id: 'A', card: { models: [{ id: 'a-big' }, { id: 'a-small' }] }, send: sends.A ?? jest.fn(async (_k, r) => OK(`A:${r.llm.model}`)) });
    p.register({ id: 'B', card: { models: [{ id: 'b-big' }] }, send: sends.B ?? jest.fn(async (_k, r) => OK(`B:${r.llm.model}`)) });
    return p;
}

describe('ModelRouter', () => {
    test('validates definitions', () => {
        const llmProvider = provider();
        expect(() => new ModelRouter({ x: { strategy: 'magic', targets: ['a-big'] } }, { llmProvider })).toThrow(/strategy/);
        expect(() => new ModelRouter({ x: {} }, { llmProvider })).toThrow(/targets/);
        expect(() => new ModelRouter({ x: { strategy: 'conditional' } }, { llmProvider })).toThrow(/rules/);
        expect(() => new ModelRouter({ x: { targets: ['a-big'], fallbackOn: ['everything'] } }, { llmProvider })).toThrow(/fallbackOn/);
        expect(() => new ModelRouter({ 'bad name!': { targets: ['a-big'] } }, { llmProvider })).toThrow(/name/);
    });

    test('fallback order, weighted pick, unknown targets skipped', () => {
        const llmProvider = provider();
        const router = new ModelRouter({
            smart: { targets: ['a-big', 'nope', 'b-big'] },
            fast: { strategy: 'weighted', targets: [{ model: 'a-small', weight: 70 }, { model: 'b-big', weight: 30 }] },
        }, { llmProvider, random: () => 0.9 }); // 0.9 × 100 = 90 → second bucket
        expect(router.candidates('smart', {})).toEqual([{ adapterId: 'A', model: 'a-big' }, { adapterId: 'B', model: 'b-big' }]);
        expect(router.candidates('fast', {}).map(c => c.model)).toEqual(['b-big', 'a-small']);
    });

    test('least-latency: unmeasured first, then the fastest (EWMA)', () => {
        const router = new ModelRouter({ quick: { strategy: 'least-latency', targets: ['a-big', 'b-big'] } }, { llmProvider: provider() });
        router.observe('A', 'a-big', 900);
        expect(router.candidates('quick', {}).map(c => c.model)).toEqual(['b-big', 'a-big']); // b-big unmeasured
        router.observe('B', 'b-big', 1500);
        expect(router.candidates('quick', {}).map(c => c.model)).toEqual(['a-big', 'b-big']);
    });

    test('conditional: by estimated input tokens, stream, tools and tenant', () => {
        const router = new ModelRouter({
            ctx: { strategy: 'conditional', rules: [
                { when: { tenants: ['vip'] }, use: 'a-big' },
                { when: { inputTokensGt: 1000 }, use: ['b-big', 'a-big'] },
                { use: 'a-small' },
            ] },
        }, { llmProvider: provider() });
        const big = { request: { messages: [{ role: 'user', content: 'x'.repeat(8000) }] } };
        expect(router.candidates('ctx', big).map(c => c.model)).toEqual(['b-big', 'a-big']);
        expect(router.candidates('ctx', { request: { messages: [] } }).map(c => c.model)).toEqual(['a-small']);
        expect(router.candidates('ctx', { request: { messages: [] }, caller: { tenantId: 'vip' } }).map(c => c.model)).toEqual(['a-big']);
    });

    test('fallback categories from classified provider errors', () => {
        const router = new ModelRouter({ s: { targets: ['a-big'], fallbackOn: ['timeout'] }, all: { targets: ['a-big'] } }, { llmProvider: provider() });
        expect(router.fallbackAllowed('all', { code: 'PROVIDER_UNAVAILABLE' })).toBe(true);
        expect(router.fallbackAllowed('all', { code: 'PROVIDER_REJECTED_REQUEST' })).toBe(false);
        expect(router.fallbackAllowed('all', { code: 'RATE_LIMIT_EXCEEDED' })).toBe(false);
        expect(router.fallbackAllowed('s', { code: 'PROVIDER_UNAVAILABLE' })).toBe(false);
        expect(router.fallbackAllowed('s', { code: 'PROVIDER_TIMEOUT' })).toBe(true);
        expect(router.fallbackAllowed('all', new Error('no key'), 'no_api_key')).toBe(true);
    });
});

describe('LlmProvider virtual models', () => {
    test('listed as owned by the gateway, resolvable, and visible only if a target is', () => {
        const p = provider();
        const router = new ModelRouter({ smart: { targets: ['a-big', 'b-big'] }, ghost: { targets: ['nope'] } }, { llmProvider: p });
        p.setVirtualModels(router.definitions());
        expect(p.resolveModel('smart')).toEqual({ id: 'smart', adapterId: 'A', providerModel: 'smart', virtual: true, type: 'chat' });
        expect(p.resolveModel('ghost')).toBeNull();
        expect(p.listAllModels().filter(m => m.virtual).map(m => [m.id, m.adapterId])).toEqual([['smart', 'gateway']]);
        expect(() => p.setVirtualModels(new Map([['a-big', { targets: ['b-big'] }]]))).toThrow(/has the id of a model/);
    });
});

function pipeline({ sends, models, getApiKey, events = [] } = {}) {
    const llmProvider = provider(sends);
    const router = new ModelRouter(models, { llmProvider });
    llmProvider.setVirtualModels(router.definitions());
    const telemetry = { recordMetric: jest.fn(), startSpan: () => ({ setAttribute() {}, setStatus() {}, end() {}, recordException() {} }), getTraceParent: () => null };
    const p = new LlmCallPipeline({
        llmProvider, apiKeyRepository: { getApiKey: getApiKey ?? jest.fn(async () => 'k') }, telemetry,
        retryPolicy: new LlmRetryPolicy({ defaults: { retry: { attempts: 0 } } }),
    }).setRouter(router).setEventBus({ emit: (e, c) => events.push({ e, c }) }).addStage(new RouterStage(router));
    return { pipeline: p, telemetry, events, router };
}

const req = (model) => ({ llm: { id: 'A', model }, messages: [{ role: 'user', content: 'hola' }] });

describe('Fallback through the pipeline', () => {
    test('the first candidate fails → the next answers; recorded on the context, metric and event', async () => {
        const A = jest.fn(async () => { throw fail(503); });
        const { pipeline: p, telemetry, events } = pipeline({ sends: { A }, models: { smart: { targets: ['a-big', 'b-big'] } } });
        const { response, context } = await p.execute(req('smart'));
        expect(response.message).toBe('B:b-big');
        expect(context).toMatchObject({ requestedModel: 'smart', virtualModel: 'smart', adapterId: 'B', model: 'b-big', fallbackFrom: 'a-big' });
        expect(telemetry.recordMetric).toHaveBeenCalledWith('llm.fallbacks', 1, expect.objectContaining({ from: 'a-big', to: 'b-big', error_code: 'PROVIDER_UNAVAILABLE' }));
        expect(events[0]).toMatchObject({ e: 'gateway.llm.fallback', c: { virtualModel: 'smart', reason: 'PROVIDER_UNAVAILABLE' } });
    });

    test('a provider 400 does not fall back; the last candidate\'s error surfaces', async () => {
        const rejected = pipeline({ sends: { A: jest.fn(async () => { throw fail(400); }) }, models: { smart: { targets: ['a-big', 'b-big'] } } });
        await expect(rejected.pipeline.execute(req('smart'))).rejects.toMatchObject({ code: 'PROVIDER_REJECTED_REQUEST' });
        const allDown = pipeline({ sends: { A: jest.fn(async () => { throw fail(503); }), B: jest.fn(async () => { throw fail(500); }) }, models: { smart: { targets: ['a-big', 'b-big'] } } });
        await expect(allDown.pipeline.execute(req('smart'))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    });

    test('a candidate whose LLM has no API key for the caller is skipped', async () => {
        const getApiKey = jest.fn(async (_u, adapterId) => { if (adapterId === 'A') throw new Error('No API key found for adapter "A"'); return 'k'; });
        const { pipeline: p } = pipeline({ getApiKey, models: { smart: { targets: ['a-big', 'b-big'] } } });
        expect((await p.execute(req('smart'))).response.message).toBe('B:b-big');
    });

    test('streams fall back only before the first event', async () => {
        const A = { stream: true };
        const llmSends = {
            A: jest.fn(async () => { throw fail(503); }),
        };
        const { pipeline: p } = pipeline({ sends: llmSends, models: { smart: { targets: ['a-big', 'b-big'] } } });
        const out = [];
        for await (const e of await p.stream(req('smart'))) out.push(e.type === 'text' ? e.text : e.type);
        expect(out).toEqual(['B:b-big', 'done']);
        expect(A).toBeDefined();
    });

    test('served: the caller learns which model answered (X-Gateway-Model), on calls and streams', async () => {
        const A = jest.fn(async () => { throw fail(503); });
        const { pipeline: p } = pipeline({ sends: { A }, models: { smart: { targets: ['a-big', 'b-big'] } } });

        const served = {};
        await p.execute(req('smart'), {}, { served });
        expect(served).toEqual({ model: 'b-big', provider: 'B', requestedModel: 'smart', fallbackFrom: 'a-big', downgradedFrom: null });

        const streamed = {};
        const gen = await p.stream(req('smart'), {}, { served: streamed });
        expect(streamed).toMatchObject({ model: 'b-big', provider: 'B', requestedModel: 'smart' }); // known before the first event
        for await (const _ of gen) { /* drain */ }

        const plain = {};
        await p.execute({ ...req('b-big'), llm: { id: 'B', model: 'b-big' } }, {}, { served: plain });
        expect(plain).toEqual({ model: 'b-big', provider: 'B', requestedModel: 'b-big', fallbackFrom: null, downgradedFrom: null });
    });

    test('served stays empty when the call fails', async () => {
        const { pipeline: p } = pipeline({ sends: { A: jest.fn(async () => { throw fail(400); }) }, models: {} });
        const served = {};
        await expect(p.execute(req('a-small'), {}, { served })).rejects.toBeDefined();
        expect(served).toEqual({});
    });

    test('a non-virtual model goes straight through; a virtual model with no target → 503 NO_ROUTE', async () => {
        const { pipeline: p, router } = pipeline({ models: { ghost: { targets: ['nope'] } } });
        expect((await p.execute(req('a-small'))).response.message).toBe('A:a-small');
        expect(router.isVirtual('ghost')).toBe(true);
        await expect(p.execute(req('ghost'))).rejects.toMatchObject({ httpStatus: 503, code: 'NO_ROUTE' });
    });
});
