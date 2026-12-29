// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ProviderLimiter = require('./ProviderLimiter');
const MemoryTokenBucketStore = require('../../../infraestructure/output/repository/ratelimit/MemoryTokenBucketStore');
const LlmProvider = require('../LlmProvider');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const KeySelector = require('../routing/KeySelector');
const RuntimeConfigStore = require('../runtime/RuntimeConfigStore');
const { MemoryRuntimeConfigRepository } = require('../../../infraestructure/output/repository/runtime/RuntimeConfigRepositories');

const req = (model = 'gpt-4o', text = 'hi') => ({ llm: { id: 'OpenAI', model }, messages: [{ role: 'user', content: text }] });

describe('ProviderLimiter', () => {
    test('model rule wins over the LLM rule; buckets per key; 429 PROVIDER_RATE_LIMITED with Retry-After', async () => {
        const l = new ProviderLimiter({ bucketStore: new MemoryTokenBucketStore(), config: { rules: [{ adapter: 'OpenAI', rpm: 1 }, { adapter: 'OpenAI', model: 'gpt-4o', rpm: 2 }] } });
        await l.take(req(), 'k1');
        await l.take(req(), 'k1');
        await expect(l.take(req(), 'k1')).rejects.toMatchObject({ httpStatus: 429, code: 'PROVIDER_RATE_LIMITED', headers: { 'Retry-After': '30' }, details: { local: true } });
        await l.take(req(), 'k2'); // another key: its own bucket
        await l.take(req('gpt-4o-mini'), 'k1');
        await expect(l.take(req('gpt-4o-mini'), 'k1')).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
        expect(await l.take({ llm: { id: 'Claude', model: 'x' }, messages: [] }, 'k')).toBeNull(); // no rule
        const status = await l.status();
        expect(status).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'OpenAI', model: 'gpt-4o', keyRef: 'k1', type: 'rpm', limit: 2, available: 0 })]));
    });

    test('tpm takes the estimate and is reconciled', async () => {
        const store = new MemoryTokenBucketStore();
        const l = new ProviderLimiter({ bucketStore: store, config: { rules: [{ adapter: 'OpenAI', tpm: 1000 }] } });
        const r = await l.take(req('m', 'x'.repeat(400)), 'k');
        expect(r.estimated).toBeGreaterThan(0);
        await l.reconcile(r, { inputTokens: 1, outputTokens: 1 });
        const [s] = await l.status();
        expect(s.available).toBeGreaterThanOrEqual(997);
    });

    test('store down: open allows, closed → 503; validation', async () => {
        const broken = { take: async () => { throw new Error('down'); }, adjust: async () => 0 };
        await expect(new ProviderLimiter({ bucketStore: broken, config: { rules: [{ adapter: 'A', rpm: 1 }] } }).take({ llm: { id: 'A' } }, 'k')).resolves.toBeNull();
        await expect(new ProviderLimiter({ bucketStore: broken, config: { failMode: 'closed', rules: [{ adapter: 'A', rpm: 1 }] } }).take({ llm: { id: 'A' } }, 'k')).rejects.toMatchObject({ httpStatus: 503 });
        expect(() => ProviderLimiter.normalize({ rules: [{ adapter: 'A' }] })).toThrow(/rpm and\/or tpm/);
        expect(() => ProviderLimiter.normalize({ rules: [{ rpm: 1 }] })).toThrow(/adapter/);
        expect(() => ProviderLimiter.normalize({ rules: [{ adapter: 'A', model: 5, rpm: 1 }] })).toThrow(/model must be a string/);
    });

    test('a rule without a model (absent, null or empty) covers every model; normalize() accepts its own output', () => {
        for (const model of [undefined, null, '']) {
            const once = ProviderLimiter.normalize({ rules: [{ adapter: 'OpenAI', model, rpm: 5 }] });
            expect(once.rules[0]).toEqual({ adapter: 'OpenAI', model: null, rpm: 5, tpm: null });
            expect(ProviderLimiter.normalize(once)).toEqual(once);
        }
        const tpmOnly = ProviderLimiter.normalize({ rules: [{ adapter: 'OpenAI', model: 'gpt-4o', tpm: 1000 }] });
        expect(ProviderLimiter.normalize(tpmOnly)).toEqual(tpmOnly);
        expect(() => ProviderLimiter.normalize({ rules: [{ adapter: 'A', rpm: null, tpm: null }] })).toThrow(/rpm and\/or tpm/);
    });

    test('runtime config (PUT /admin/config/providerLimits): a rule without a model is saved and applied', async () => {
        const limiter = new ProviderLimiter({ bucketStore: new MemoryTokenBucketStore(), config: { rules: [] } });
        const store = new RuntimeConfigStore({
            repository: new MemoryRuntimeConfigRepository(),
            refreshMs: 0,
            // Same section as AiGatewayBuilder wires.
            sections: { providerLimits: { fromConfig: { rules: [] }, validate: (raw) => ProviderLimiter.normalize(raw ?? {}), apply: (v) => limiter.setConfig(v) } },
        });
        await store.init();
        await store.set('providerLimits', { rules: [{ adapter: 'OpenAI', rpm: 1 }], failMode: 'open' });
        expect(limiter.size).toBe(1);
        // Every model of the LLM, one bucket per model and key.
        await limiter.take(req('gpt-4o-mini'), 'k1');
        await expect(limiter.take(req('gpt-4o-mini'), 'k1')).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
        await expect(limiter.take(req('gpt-4o'), 'k1')).resolves.toBeDefined();
    });

    test('in the pipeline: checked before the provider, the local limiter steps aside, no breaker failure, no key cooldown', async () => {
        const provider = new LlmProvider();
        const adapter = { id: 'OpenAI', send: jest.fn(async () => ({ message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 })) };
        provider.register(adapter);
        const selector = new KeySelector();
        const pipeline = new LlmCallPipeline({ llmProvider: provider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'k', keyId: 'default', keyRef: 'ref' }), getApiKey: async () => 'k' } });
        const limiter = new ProviderLimiter({ bucketStore: new MemoryTokenBucketStore({ now: () => 1_000_000 }), // frozen clock: no refill while 101 calls run (was flaky under load)
            config: { rules: [{ adapter: 'OpenAI', rpm: 100 }] } });
        pipeline.setProviderLimiter(limiter);
        for (let i = 0; i < 100; i++) await pipeline.execute(req());
        await expect(pipeline.execute(req())).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
        expect(adapter.send).toHaveBeenCalledTimes(100); // > 60: BEE_AI_RATE_LIMIT_RPM no longer applies to a covered model
        expect(provider.resilienceStatus().circuits[0]).toMatchObject({ provider: 'OpenAI', state: 'closed', consecutiveFailures: 0 });
        expect(selector.status()).toEqual([]);
    });
});

describe('AiGateway.adminResilience', () => {
    const AiGateway = require('../../facade/AiGateway');
    test('returns the replica state; resilienceReaderRoles restricts it', async () => {
        const gw = Object.create(AiGateway.prototype);
        gw.resilience = { readerRoles: ['ops'], status: async () => ({ circuits: [{ provider: 'OpenAI', state: 'open' }] }) };
        await expect(gw.adminResilience({ origin: { roles: ['dev'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'RESILIENCE_FORBIDDEN' });
        expect(await gw.adminResilience({ origin: { roles: ['ops'] } })).toEqual({ circuits: [{ provider: 'OpenAI', state: 'open' }] });
    });
});
