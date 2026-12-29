// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const KeySelector = require('./KeySelector');
const TenantService = require('../TenantService');
const LlmProvider = require('../LlmProvider');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');
const MemoryTenantRepository = require('../../../infraestructure/output/repository/tenant/MemoryTenantRepository');
const ApiKeyRepository = require('../../../infraestructure/output/repository/apikey/ApiKeyRepository');
const TenantAwareApiKeyRepository = require('../../../infraestructure/output/repository/apikey/TenantAwareApiKeyRepository');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const cipher = { encrypt: (v) => `enc(${v})`, decrypt: (v) => v.replace(/^enc\((.*)\)$/, '$1') };

describe('KeySelector', () => {
    test('weighted pick; keyRef is a hash, never the key', () => {
        const s = new KeySelector({ random: () => 0.8 });
        const keys = [{ keyId: 'a', apiKey: 'sk-a', weight: 3 }, { keyId: 'b', apiKey: 'sk-b', weight: 1 }];
        expect(s.pick(keys).keyId).toBe('b'); // 0.8 × 4 = 3.2 → second
        expect(new KeySelector({ random: () => 0.1 }).pick(keys).keyId).toBe('a');
        expect(KeySelector.keyRef('sk-a')).toMatch(/^k_[0-9a-f]{12}$/);
        expect(KeySelector.keyRef('sk-a')).not.toContain('sk-a');
        expect(s.pick([])).toBeNull();
    });

    test('429 cools a key down for Retry-After; 401/403 for 10 min; all cooling → the soonest', () => {
        let now = 0;
        const s = new KeySelector({ random: () => 0, now: () => now });
        const keys = [{ keyId: 'a', apiKey: 'sk-a' }, { keyId: 'b', apiKey: 'sk-b' }];
        s.report(KeySelector.keyRef('sk-a'), { provider: 'X', code: 'PROVIDER_RATE_LIMITED', headers: { 'Retry-After': '5' } });
        expect(s.pick(keys).keyId).toBe('b');
        s.report(KeySelector.keyRef('sk-b'), { provider: 'X', code: 'PROVIDER_AUTH_FAILED', upstreamStatus: 401 });
        expect(s.pick(keys).keyId).toBe('a'); // both cooling: a recovers first
        now = 5001;
        expect(s.pick(keys).keyId).toBe('a');
        expect(s.cooldownMs(KeySelector.keyRef('sk-b'))).toBeGreaterThan(0);
        s.report('k_x', { code: 'RATE_LIMIT_EXCEEDED' }); // not a provider error: ignored
    });
});

describe('TenantService — several keys per LLM', () => {
    async function tenant() {
        const repo = new MemoryTenantRepository();
        const service = new TenantService(repo, cipher);
        const t = await service.create('acme');
        await service.setLlm(t.id, 'Claude', 'sk-default', 'paid');
        return { service, id: t.id };
    }

    test('add / list (no secrets) / disable / remove; default is the setLlm key', async () => {
        const { service, id } = await tenant();
        const { keyId } = await service.addLlmKey(id, 'Claude', 'sk-second', { weight: 3, label: 'team B' });
        const [llm] = await service.listLlms(id);
        expect(llm.keys).toEqual([
            { id: 'default', status: 'enabled', weight: 1, label: null, region: null },
            { id: keyId, status: 'enabled', weight: 3, label: 'team B', region: null },
        ]);
        expect(JSON.stringify(llm)).not.toContain('sk-');
        expect((await service.getLlmKeys(id, 'Claude')).map(k => k.apiKey)).toEqual(['sk-default', 'sk-second']);

        await service.setLlmKeyEnabled(id, 'Claude', keyId, false);
        expect((await service.getLlmKeys(id, 'Claude')).map(k => k.keyId)).toEqual(['default']);
        await service.removeLlmKey(id, 'Claude', keyId);
        expect((await service.listLlms(id))[0].keys.map(k => k.id)).toEqual(['default']);
        await expect(service.removeLlmKey(id, 'Claude', 'default')).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.removeLlmKey(id, 'Claude', 'nope')).rejects.toMatchObject({ httpStatus: 404 });
        await expect(service.addLlmKey(id, 'OpenAI', 'sk')).rejects.toMatchObject({ httpStatus: 404 }); // LLM not configured
    });

    test('replacing the default key keeps the extra ones; disabling the LLM disables every key', async () => {
        const { service, id } = await tenant();
        await service.addLlmKey(id, 'Claude', 'sk-second');
        await service.setLlm(id, 'Claude', 'sk-new-default');
        expect((await service.getLlmKeys(id, 'Claude')).map(k => k.apiKey)).toEqual(['sk-new-default', 'sk-second']);
        await service.setLlmEnabled(id, 'Claude', false);
        expect(await service.getLlmKeys(id, 'Claude')).toEqual([]);
        await service.setLlmEnabled(id, 'Claude', true);
        expect(await service.getLlmKeys(id, 'Claude')).toHaveLength(2);
        expect(await service.getLlm(id, 'Claude')).toBe('sk-new-default'); // legacy single-key path unchanged
    });

    test('tenants stored before this change (plain string or no keys) still resolve', async () => {
        const repo = new MemoryTenantRepository();
        const service = new TenantService(repo, cipher);
        const t = await service.create('legacy');
        await repo.setLlm(t.id, 'Claude', 'enc(sk-old)');
        expect(await service.getLlmKeys(t.id, 'Claude')).toEqual([{ keyId: 'default', apiKey: 'sk-old', weight: 1, region: null }]);
    });
});

describe('API key repositories', () => {
    test('flat (aiCredentials): the same agent several times = several keys', async () => {
        const repo = new ApiKeyRepository({}, { keySelector: new KeySelector({ random: () => 0.99 }) });
        repo.addApiKey('Claude', 'sk-1');
        repo.addApiKey('Claude', 'sk-2', { weight: 1 });
        expect(repo.getApiKey('u', 'Claude')).toBe('sk-1'); // legacy answer: the first
        expect((await repo.getApiKeyEntry('u', 'Claude')).apiKey).toBe('sk-2');
        expect(await repo.getApiKeyEntry('u', 'Claude')).toMatchObject({ keyRef: expect.stringMatching(/^k_/) });
    });

    test('tenant: picks among the tenant\'s enabled keys', async () => {
        const tenantService = { getLlmKeys: jest.fn(async () => [{ keyId: 'default', apiKey: 'sk-a', weight: 1 }, { keyId: 'k2', apiKey: 'sk-b', weight: 1 }]) };
        const repo = new TenantAwareApiKeyRepository({ accountService: { getByUsername: async () => ({ tenantId: 't' }) }, tenantService, keySelector: new KeySelector({ random: () => 0.7 }) });
        expect((await repo.getApiKeyEntry('u', 'Claude')).keyId).toBe('k2');
        tenantService.getLlmKeys.mockResolvedValueOnce([]);
        await expect(repo.getApiKeyEntry('u', 'Claude')).rejects.toThrow(/No API key found/);
    });
});

describe('Pipeline + LlmProvider with several keys', () => {
    test('a key that gets a 429 is cooled down and the retry uses another key; one breaker per key', async () => {
        const send = jest.fn(async (apiKey) => {
            if (apiKey === 'sk-1') throw Object.assign(new Error('slow down'), { status: 429, headers: { 'retry-after': '1' } });
            return { message: `ok with ${apiKey}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 };
        });
        const llmProvider = new LlmProvider();
        llmProvider.register({ id: 'Acme', card: { models: [{ id: 'm' }] }, send });
        const repo = new ApiKeyRepository({}, { keySelector: new KeySelector({ random: () => 0 }) });
        repo.addApiKey('Acme', 'sk-1');
        repo.addApiKey('Acme', 'sk-2');
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: repo, retryPolicy: new LlmRetryPolicy({}, { random: () => 0 }), sleep: async () => {} });

        const { response, context } = await pipeline.execute({ llm: { id: 'Acme', model: 'm' }, messages: [{ role: 'user', content: 'x' }] });
        expect(response.message).toBe('ok with sk-2');
        expect(context.attempts).toBe(2);
        expect(context.keyRef).toBe(KeySelector.keyRef('sk-2'));
        // next call skips the cooled-down key straight away
        expect((await pipeline.execute({ llm: { id: 'Acme', model: 'm' }, messages: [{ role: 'user', content: 'x' }] })).response.message).toBe('ok with sk-2');

        const providers = llmProvider.circuitStates().map(s => s.attrs);
        expect(providers).toEqual(expect.arrayContaining([{ provider: 'Acme', key: KeySelector.keyRef('sk-1') }, { provider: 'Acme', key: KeySelector.keyRef('sk-2') }]));
    });
});
