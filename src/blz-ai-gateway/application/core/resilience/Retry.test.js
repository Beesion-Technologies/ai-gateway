// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LlmRetryPolicy = require('./LlmRetryPolicy');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const providerError = (status, headers) => Object.assign(new Error(`provider ${status}`), { status, ...(headers ? { headers } : {}) });
const OK = { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 };

describe('LlmRetryPolicy', () => {
    test('defaults keep what the SDKs did (2 retries, 10 min timeout); policies by LLM then model', () => {
        const policy = new LlmRetryPolicy({ defaults: { retry: { baseMs: 100 } }, policies: { Acme: { retry: { attempts: 5 }, timeoutMs: 1000 }, big: { timeoutMs: 50 } } });
        expect(new LlmRetryPolicy().resolve('X', 'y')).toMatchObject({ retry: { attempts: 2, retryOn: [429, 502, 503, 504] }, timeoutMs: 600000 });
        expect(policy.resolve('Acme', 'small')).toMatchObject({ retry: { attempts: 5, baseMs: 100 }, timeoutMs: 1000 });
        expect(policy.resolve('Acme', 'big').timeoutMs).toBe(50);
        expect(() => new LlmRetryPolicy({ defaults: { retry: { attempts: -1 } } })).toThrow(/attempts/);
        expect(() => new LlmRetryPolicy({ policies: { x: { timeoutMs: 0 } } })).toThrow(/timeoutMs/);
    });

    test('only provider errors in retryOn are retried; Retry-After wins over backoff; long Retry-After fails fast', () => {
        const policy = new LlmRetryPolicy({}, { random: () => 0.5 });
        const { retry } = policy.resolve('A', 'm');
        const fromProvider = (httpStatus, headers = {}) => ({ provider: 'A', httpStatus, headers });
        expect(policy.delayMs(fromProvider(503), 0, retry)).toBe(250);   // 0.5 × min(8000, 500×2⁰)
        expect(policy.delayMs(fromProvider(503), 1, retry)).toBe(500);   // 0.5 × 1000
        expect(policy.delayMs(fromProvider(503), 2, retry)).toBeNull();  // attempts exhausted
        expect(policy.delayMs(fromProvider(429, { 'Retry-After': '3' }), 0, retry)).toBe(3000);
        expect(policy.delayMs(fromProvider(429, { 'Retry-After': '60' }), 0, retry)).toBeNull();
        expect(policy.delayMs(fromProvider(400), 0, retry)).toBeNull();
        expect(policy.delayMs(fromProvider(502), 0, retry)).not.toBeNull();
        expect(policy.delayMs({ ...fromProvider(502), code: 'PROVIDER_AUTH_FAILED' }, 0, retry)).toBeNull(); // provider 401/403
        expect(policy.delayMs({ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' }, 0, retry)).toBeNull(); // circuit open: gateway-side
        expect(policy.delayMs({ httpStatus: 429, code: 'RATE_LIMIT_EXCEEDED' }, 0, retry)).toBeNull();   // our own rate limit
    });
});

function setup({ send, stream, routing = {} } = {}) {
    const llmProvider = new LlmProvider();
    llmProvider.register({ id: 'Acme', card: { models: [{ id: 'm', default: true }] }, send, ...(stream ? { stream } : {}) });
    const telemetry = { recordMetric: jest.fn(), startSpan: () => ({ setAttribute() {}, setStatus() {}, end() {}, recordException() {} }), getTraceParent: () => null };
    const slept = [];
    const pipeline = new LlmCallPipeline({
        llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, telemetry,
        retryPolicy: new LlmRetryPolicy(routing, { random: () => 1 }), sleep: async (ms) => { slept.push(ms); },
    });
    const request = { llm: { id: 'Acme', model: 'm' }, messages: [{ role: 'user', content: 'hola' }] };
    return { pipeline, request, slept, telemetry };
}

describe('LlmCallPipeline retries', () => {
    test('a transient provider error is retried and the call succeeds; attempts recorded', async () => {
        const send = jest.fn().mockRejectedValueOnce(providerError(503)).mockRejectedValueOnce(providerError(429, { 'retry-after': '2' })).mockResolvedValueOnce(OK);
        const { pipeline, request, slept, telemetry } = setup({ send });
        const { response, context } = await pipeline.execute(request);
        expect(response.message).toBe('ok');
        expect(send).toHaveBeenCalledTimes(3);
        expect(slept).toEqual([500, 2000]); // backoff (random 1 × 500), then the provider's Retry-After
        expect(context.attempts).toBe(3);
        expect(telemetry.recordMetric.mock.calls.filter(c => c[0] === 'llm.retries').map(c => c[2].error_code)).toEqual(['PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED']);
    });

    test('non-retryable errors and exhausted attempts surface the error', async () => {
        const auth = setup({ send: jest.fn().mockRejectedValue(providerError(401)) });
        await expect(auth.pipeline.execute(auth.request)).rejects.toMatchObject({ httpStatus: 502, code: 'PROVIDER_AUTH_FAILED' });
        expect(auth.slept).toEqual([]);

        const down = setup({ send: jest.fn().mockRejectedValue(providerError(500)), routing: { defaults: { retry: { attempts: 1 } } } });
        await expect(down.pipeline.execute(down.request)).rejects.toMatchObject({ httpStatus: 502 });
        expect(down.slept).toHaveLength(1);
    });

    test('timeout: a provider that does not answer in time → 504 PROVIDER_TIMEOUT (signal aborted)', async () => {
        let aborted = false;
        const send = jest.fn((_k, _r, { signal }) => new Promise(() => { signal?.addEventListener('abort', () => { aborted = true; }); }));
        const { pipeline, request } = setup({ send, routing: { defaults: { timeoutMs: 30, retry: { attempts: 0 } } } });
        await expect(pipeline.execute(request)).rejects.toMatchObject({ httpStatus: 504, code: 'PROVIDER_TIMEOUT' });
        expect(aborted).toBe(true);
    });

    test('streams: retried before the first event, never after', async () => {
        let calls = 0;
        const stream = jest.fn(async function* () {
            calls += 1;
            if (calls === 1) throw providerError(503);
            yield { type: 'text', text: 'ho' };
            if (calls === 2) throw providerError(503); // mid-stream: not retried
            yield { type: 'done', response: OK };
        });
        const { pipeline, request } = setup({ send: jest.fn(), stream });
        const events = await pipeline.stream(request);
        const seen = [];
        await expect((async () => { for await (const e of events) seen.push(e.type); })()).rejects.toMatchObject({ httpStatus: 503 });
        expect(seen).toEqual(['text']);
        expect(calls).toBe(2);
    });

    test('streams: streamIdleTimeoutMs ends a stream that stalls mid-answer with 504', async () => {
        const stream = jest.fn(async function* () {
            yield { type: 'text', text: 'a' };
            await new Promise(r => setTimeout(r, 80)); // stalls
            yield { type: 'done', response: OK };
        });
        const { pipeline, request } = setup({ send: jest.fn(), stream, routing: { defaults: { streamIdleTimeoutMs: 30 } } });
        const seen = [];
        await expect((async () => { for await (const e of await pipeline.stream(request)) seen.push(e.type); })()).rejects.toMatchObject({ httpStatus: 504, code: 'PROVIDER_TIMEOUT' });
        expect(seen).toEqual(['text']);
    });

    test('streams: the timeout bounds the wait for the first event only', async () => {
        const stream = jest.fn(async function* () {
            yield { type: 'text', text: 'a' };
            await new Promise(r => setTimeout(r, 60)); // longer than the timeout, after the first event
            yield { type: 'done', response: OK };
        });
        const { pipeline, request } = setup({ send: jest.fn(), stream, routing: { defaults: { timeoutMs: 30 } } });
        const out = [];
        for await (const e of await pipeline.stream(request)) out.push(e.type);
        expect(out).toEqual(['text', 'done']);
    });
});
