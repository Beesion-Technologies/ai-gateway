// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// the rows not already covered by
// Routing / Retry / Keys / ProviderLimiter / LlmAvailability / RateLimit tests.
const ModelRouter = require('./ModelRouter');
const RouterStage = require('./RouterStage');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');
const ProviderLimiter = require('../resilience/ProviderLimiter');
const UsageService = require('../usage/UsageService');
const UsageStage = require('../usage/UsageStage');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');
const MemoryTokenBucketStore = require('../../../infraestructure/output/repository/ratelimit/MemoryTokenBucketStore');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const OK = (text) => ({ message: text, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 10 });
const fail = (status, headers) => Object.assign(new Error(`provider ${status}`), { status, ...(headers ? { headers } : {}) });
const req = (model) => ({ llm: { id: 'A', model }, messages: [{ role: 'user', content: 'hola' }] });

function setup({ sendA, sendB, models = {}, retry = { attempts: 0 }, sleep } = {}) {
    const llmProvider = new LlmProvider();
    llmProvider.register({ id: 'A', card: { models: [{ id: 'a-big' }] }, send: sendA ?? jest.fn(async (_k, r) => OK(`A:${r.llm.model}`)) });
    llmProvider.register({ id: 'B', card: { models: [{ id: 'b-big' }] }, send: sendB ?? jest.fn(async (_k, r) => OK(`B:${r.llm.model}`)) });
    const router = new ModelRouter(models, { llmProvider });
    llmProvider.setVirtualModels(router.definitions());
    const repository = new MemoryUsageRepository();
    const usage = new UsageService({ repository, flushMs: 0 });
    const telemetry = { recordMetric: jest.fn(), startSpan: () => ({ setAttribute() {}, setStatus() {}, end() {}, recordException() {} }), getTraceParent: () => null };
    const pipeline = new LlmCallPipeline({
        llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, telemetry,
        retryPolicy: new LlmRetryPolicy({ defaults: { retry } }, { random: () => 1 }), ...(sleep ? { sleep } : {}),
    }).setRouter(router).addStage(new RouterStage(router)).addStage(new UsageStage(usage));
    const records = async () => { await new Promise(r => setImmediate(r)); await usage.flush(); return (await repository.query({})).records; };
    return { pipeline, telemetry, records, llmProvider };
}

describe('Ruteo y resiliencia', () => {
    test('Modelos virtuales: the usage record says which model was asked, which answered and fallbackFrom', async () => {
        const { pipeline, records } = setup({ sendA: jest.fn(async () => { throw fail(503); }), models: { smart: { targets: ['a-big', 'b-big'] } } });
        await pipeline.execute(req('smart'), { origin: { username: 'ana' } });
        expect(await records()).toEqual([expect.objectContaining({ status: 'ok', requestedModel: 'smart', adapterId: 'B', model: 'b-big', fallbackFrom: 'a-big', username: 'ana' })]);
    });

    test('Fallback real: an invalid key on the first target (401) → the second answers; metric gateway.llm.fallbacks', async () => {
        const sendA = jest.fn(async () => { throw fail(401); });
        const { pipeline, telemetry, records } = setup({ sendA, models: { smart: { targets: ['a-big', 'b-big'] } } });
        const { response } = await pipeline.execute(req('smart'));
        expect(response.message).toBe('B:b-big');
        expect(sendA).toHaveBeenCalledTimes(1); // an auth error is never retried on the same target
        expect(telemetry.recordMetric).toHaveBeenCalledWith('llm.fallbacks', 1, expect.objectContaining({ from: 'a-big', to: 'b-big', error_code: 'PROVIDER_AUTH_FAILED' }));
        expect((await records())[0]).toMatchObject({ model: 'b-big', fallbackFrom: 'a-big' });

        // fallbackOn without provider_auth: the 401 surfaces (502 PROVIDER_AUTH_FAILED) instead
        const strict = setup({ sendA: jest.fn(async () => { throw fail(401); }), models: { smart: { targets: ['a-big', 'b-big'], fallbackOn: ['provider_error'] } } });
        await expect(strict.pipeline.execute(req('smart'))).rejects.toMatchObject({ httpStatus: 502, code: 'PROVIDER_AUTH_FAILED' });
    });

    test('Reintentos: a 429 with Retry-After is retried after that wait; attempts on the usage record', async () => {
        const slept = [];
        let n = 0;
        const sendA = jest.fn(async (_k, r) => { if (n++ === 0) throw fail(429, { 'retry-after': '2' }); return OK(`A:${r.llm.model}`); });
        const { pipeline, records } = setup({ sendA, retry: { attempts: 2 }, sleep: async (ms) => { slept.push(ms); } });
        const { context } = await pipeline.execute(req('a-big'));
        expect(slept).toEqual([2000]);
        expect(context.attempts).toBe(2);
        expect((await records())[0]).toMatchObject({ status: 'ok', attempts: 2 });
    });

    test('Circuit breaker por llave: failures of one key open only its circuit; the other key keeps answering', async () => {
        const send = jest.fn(async (apiKey) => { if (apiKey === 'bad') throw fail(500); return OK('ok'); });
        const p = new LlmProvider();
        p.register({ id: 'A', card: { models: [{ id: 'a-big' }] }, send });
        const threshold = p.resilienceStatus().config.circuitBreaker.failureThreshold;
        for (let i = 0; i < threshold; i++) await expect(p.send(req('a-big'), 'bad', { keyRef: 'r-bad' })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
        const calls = send.mock.calls.length;
        await expect(p.send(req('a-big'), 'bad', { keyRef: 'r-bad' })).rejects.toMatchObject({ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' });
        expect(send.mock.calls.length).toBe(calls); // open: the provider is not called
        await expect(p.send(req('a-big'), 'good', { keyRef: 'r-good' })).resolves.toMatchObject({ message: 'ok' });
        const circuits = Object.fromEntries(p.resilienceStatus().circuits.map(c => [c.keyRef, c.state]));
        expect(circuits).toEqual({ 'r-bad': 'open', 'r-good': 'closed' });
    });

    test('Límites hacia el proveedor: two replicas sharing the store share the rpm (429 PROVIDER_RATE_LIMITED)', async () => {
        const store = new MemoryTokenBucketStore(); // stands for the shared Redis
        const config = { rules: [{ adapter: 'A', model: 'a-big', rpm: 2 }] };
        const replica1 = new ProviderLimiter({ bucketStore: store, config });
        const replica2 = new ProviderLimiter({ bucketStore: store, config });
        await replica1.take(req('a-big'), 'key');
        await replica2.take(req('a-big'), 'key');
        await expect(replica1.take(req('a-big'), 'key')).rejects.toMatchObject({ httpStatus: 429, code: 'PROVIDER_RATE_LIMITED' });
        await expect(replica2.take(req('a-big'), 'key')).rejects.toMatchObject({ httpStatus: 429, code: 'PROVIDER_RATE_LIMITED' });
        // each replica with its own store would have let 2 calls each through
        const alone = new ProviderLimiter({ bucketStore: new MemoryTokenBucketStore(), config });
        await alone.take(req('a-big'), 'key');
        await expect(alone.take(req('a-big'), 'key')).resolves.toBeDefined();
    });
});
