// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ResidencyStage = require('./ResidencyStage');
const { validateRegions } = require('./Residency');
const ApiKeyRepository = require('../../../infraestructure/output/repository/apikey/ApiKeyRepository');
const TenantAwareApiKeyRepository = require('../../../infraestructure/output/repository/apikey/TenantAwareApiKeyRepository');
const TenantService = require('../TenantService');
const MemoryTenantRepository = require('../../../infraestructure/output/repository/tenant/MemoryTenantRepository');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');

const plainCipher = { encrypt: async (v) => `enc:${v}`, decrypt: async (v) => v.slice(4) };
const llmProvider = {
    modelRegions: (adapterId, model) => ({ 'us-only': ['us'], 'eu-model': ['eu', 'us'] })[model] ?? null,
    send: jest.fn(async (request, apiKey) => ({ message: `answered with ${apiKey}`, usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end_turn' })),
};

describe('data residency', () => {
    test('regions are validated', () => {
        expect(validateRegions(['EU', 'eu', 'us-east'])).toEqual(['eu', 'us-east']);
        expect(() => validateRegions(['bad region'])).toThrow(/invalid region/);
        expect(() => validateRegions('eu')).toThrow(/array/);
    });

    test('stage: Tenant regions win over the default; models declared elsewhere are dropped (virtual model narrowed)', async () => {
        const tenants = { acme: { residency: { regions: ['eu'] } }, open: {} };
        const stage = new ResidencyStage({
            llmProvider, defaultRegions: ['us'],
            callerDirectory: { identify: async (ctx) => ({ tenantId: ctx.username === 'ana' ? 'acme' : ctx.username === 'beto' ? 'open' : null }) },
            tenantLookup: async (id) => tenants[id],
        });
        const ctx = { username: 'ana', request: { llm: { id: 'A', model: 'us-only' } }, virtualModel: 'smart',
            candidates: [{ adapterId: 'A', model: 'us-only' }, { adapterId: 'B', model: 'eu-model' }] };
        await stage.before(ctx);
        expect(ctx.residency).toEqual(['eu']);
        expect(ctx.candidates).toEqual([{ adapterId: 'B', model: 'eu-model' }]);
        expect(ctx.request.llm).toMatchObject({ id: 'B', model: 'eu-model' });

        await expect(stage.before({ username: 'ana', request: { llm: { id: 'A', model: 'us-only' } } })).rejects.toMatchObject({ httpStatus: 409, code: 'RESIDENCY_UNSATISFIABLE' });
        const other = { username: 'beto', request: { llm: { id: 'A', model: 'us-only' } } };
        await stage.before(other); // tenant without residency → gateway default (us)
        expect(other.residency).toEqual(['us']);
    });

    test('stage: a failed Tenant lookup keeps the last known regions, never runs unrestricted', async () => {
        let fail = false; let now = 0;
        const stage = new ResidencyStage({ llmProvider, ttlMs: 10, now: () => now,
            callerDirectory: { identify: async () => ({ tenantId: 'acme' }) },
            tenantLookup: async () => { if (fail) throw new Error('mongo down'); return { residency: { regions: ['eu'] } }; } });
        const ctx = () => ({ username: 'x', request: { llm: { id: 'A', model: 'm' } } });
        await stage.before(ctx());
        fail = true; now = 100;
        const c = ctx(); await stage.before(c);
        expect(c.residency).toEqual(['eu']);
        const fresh = new ResidencyStage({ llmProvider, callerDirectory: { identify: async () => ({ tenantId: 'acme' }) }, tenantLookup: async () => { throw new Error('mongo down'); } });
        await expect(fresh.before(ctx())).rejects.toThrow('mongo down');
    });

    test('flat keys: only keys declared in an allowed region; keys without region are unusable under residency', async () => {
        const repo = new ApiKeyRepository();
        repo.addApiKey('Claude', 'k-us', { region: 'us' });
        repo.addApiKey('Claude', 'k-eu', { region: 'eu' });
        repo.addApiKey('OpenAI', 'k-any');
        expect(await repo.getApiKeyEntry('u', 'Claude', { regions: ['eu'] })).toMatchObject({ apiKey: 'k-eu', region: 'eu' });
        expect((await repo.getApiKeyEntry('u', 'OpenAI')).apiKey).toBe('k-any'); // no residency: unchanged
        await expect(repo.getApiKeyEntry('u', 'OpenAI', { regions: ['eu'] })).rejects.toMatchObject({ httpStatus: 409, code: 'RESIDENCY_UNSATISFIABLE' });
        const legacy = new ApiKeyRepository({ Gemini: 'k-legacy' });
        await expect(legacy.getApiKeyEntry('u', 'Gemini', { regions: ['eu'] })).rejects.toMatchObject({ httpStatus: 409 });
    });

    test('Tenant keys: region per key (default included, kept when the key is replaced), residency on the Tenant', async () => {
        const tenantRepository = new MemoryTenantRepository();
        const tenants = new TenantService(tenantRepository, plainCipher);
        const t = await tenants.create('acme');
        await tenants.setLlm(t.id, 'Claude', 'k-default');
        await tenants.setLlmKeyRegion(t.id, 'Claude', 'default', 'us');
        const { keyId } = await tenants.addLlmKey(t.id, 'Claude', 'k-eu', { region: 'EU' });
        await tenants.setLlm(t.id, 'Claude', 'k-default-2'); // replaced: region stays
        expect((await tenants.listLlms(t.id))[0].keys.map(k => [k.id, k.region])).toEqual([['default', 'us'], [keyId, 'eu']]);
        await expect(tenants.setLlmKeyRegion(t.id, 'Claude', 'nope', 'eu')).rejects.toMatchObject({ httpStatus: 404 });
        expect((await tenants.setResidency(t.id, { regions: ['eu'] })).residency).toEqual({ regions: ['eu'] });

        const accountService = { getByUsername: async () => ({ tenantId: t.id }) };
        const keys = new TenantAwareApiKeyRepository({ accountService, tenantService: tenants });
        expect(await keys.getApiKeyEntry('ana', 'Claude', { regions: ['eu'] })).toMatchObject({ apiKey: 'k-eu', region: 'eu' });
        await expect(keys.getApiKeyEntry('ana', 'Claude', { regions: ['br'] })).rejects.toMatchObject({ code: 'RESIDENCY_UNSATISFIABLE' });
    });

    test('pipeline: the key region is recorded; a downgraded model served elsewhere is still refused', async () => {
        const repo = new ApiKeyRepository();
        repo.addApiKey('A', 'k-eu', { region: 'eu' });
        const residency = { name: 'residency', before: (ctx) => { ctx.residency = ['eu']; } };
        let seen;
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: repo, retryPolicy: new LlmRetryPolicy(), stages: [residency, { name: 'spy', after: (ctx) => { seen = ctx.region; } }] });
        await pipeline.execute({ llm: { id: 'A', model: 'eu-model' }, messages: [{ role: 'user', content: 'hola' }] }, {});
        expect(llmProvider.send.mock.calls.at(-1)[1]).toBe('k-eu');
        expect(seen).toBe('eu');
        const downgrade = { name: 'admission', before: (ctx) => { ctx.request = { ...ctx.request, llm: { ...ctx.request.llm, model: 'us-only' } }; } };
        const p2 = new LlmCallPipeline({ llmProvider, apiKeyRepository: repo, retryPolicy: new LlmRetryPolicy(), stages: [residency, downgrade] });
        await expect(p2.execute({ llm: { id: 'A', model: 'eu-model' }, messages: [{ role: 'user', content: 'hola' }] }, {})).rejects.toMatchObject({ httpStatus: 409 });
    });
});
