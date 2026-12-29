// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TenantLlmLimiter = require('./TenantLlmLimiter');
const TenantService = require('../TenantService');
const MemoryTokenBucketStore = require('../../../infraestructure/output/repository/ratelimit/MemoryTokenBucketStore');
const MemoryTenantRepository = require('../../../infraestructure/output/repository/tenant/MemoryTenantRepository');
const MemoryAccountRepository = require('../../../infraestructure/output/repository/account/MemoryAccountRepository');
const AccountService = require('../AccountService');
const LlmProvider = require('../LlmProvider');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const ModelRouter = require('../routing/ModelRouter');
const RouterStage = require('../routing/RouterStage');
const AuditedFacade = require('../audit/AuditedFacade');

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const OK = (text) => ({ message: text, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 });
const req = (id, model, text = 'hi') => ({ llm: { id, model }, messages: [{ role: 'user', content: text }] });
const cipher = { encrypt: async (v) => `enc(${v})`, decrypt: async (v) => v.replace(/^enc\((.*)\)$/, '$1') };
const frozen = () => new MemoryTokenBucketStore({ now: () => 1_000_000 }); // no refill while a test runs

/** A directory that says which Tenant each user belongs to. */
const directory = (tenants) => ({ identify: async (ctx) => { ctx.caller = ctx.caller ?? { username: ctx.username, tenantId: tenants[ctx.username] ?? null }; return ctx.caller; } });
const ctxOf = (username) => ({ username });

function limiterWith(llms, { tenants = { ana: 't1', bob: 't2' }, store = frozen(), ...opts } = {}) {
    const lookup = jest.fn(async (id) => ({ id, llms: llms[id] ?? {} }));
    return { lookup, store, limiter: new TenantLlmLimiter({ tenantLookup: lookup, callerDirectory: directory(tenants), bucketStore: store, ...opts }) };
}

describe('TenantLlmLimiter', () => {
    test('normalize: rpm/tpm and per-model limits; nothing set → null; invalid values → 400 INVALID_LLM_LIMITS', () => {
        expect(TenantLlmLimiter.normalize({ rpm: 10, models: { 'gpt-4o': { tpm: 500 } } })).toEqual({ rpm: 10, tpm: null, models: { 'gpt-4o': { rpm: null, tpm: 500 } } });
        expect(TenantLlmLimiter.normalize(null)).toBeNull();
        expect(TenantLlmLimiter.normalize({})).toBeNull();
        expect(TenantLlmLimiter.normalize({ rpm: null, tpm: '' })).toBeNull();
        const once = TenantLlmLimiter.normalize({ tpm: 100 });
        expect(TenantLlmLimiter.normalize(once)).toEqual(once); // its own output passes again
        expect(() => TenantLlmLimiter.normalize({ rpm: 0 })).toThrow(expect.objectContaining({ httpStatus: 400, code: 'INVALID_LLM_LIMITS' }));
        expect(() => TenantLlmLimiter.normalize({ rpm: 1.5 })).toThrow(/positive integer/);
        expect(() => TenantLlmLimiter.normalize({ models: { m: {} } })).toThrow(/needs rpm and\/or tpm/);
        expect(() => TenantLlmLimiter.normalize({ models: [] })).toThrow(/models must be an object/);
        expect(() => TenantLlmLimiter.normalize([])).toThrow(/must be an object/);
    });

    test('the LLM total counts every model; a model limit adds its own bucket; 429 TENANT_LLM_RATE_LIMITED with headers', async () => {
        const { limiter } = limiterWith({ t1: { OpenAI: { apiKey: 'x', limits: { rpm: 3, models: { 'gpt-4o': { rpm: 1 } } } } } });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o'));
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o'))).rejects.toMatchObject({
            httpStatus: 429, code: 'TENANT_LLM_RATE_LIMITED',
            headers: { 'Retry-After': expect.any(String), 'x-ratelimit-limit-requests': '1' },
            details: { scope: 'tenant', tenantId: 't1', provider: 'OpenAI', model: 'gpt-4o', type: 'requests', limit: 1 },
        });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o-mini'));
        await limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o-mini')); // total 3: gpt-4o + 2 × mini
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o-mini'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED', details: { model: null, limit: 3 } });
    });

    test('per Tenant and per LLM; no Tenant, no limits or a failed lookup → not limited', async () => {
        const { limiter, lookup } = limiterWith({ t1: { OpenAI: { apiKey: 'x', limits: { rpm: 1 } }, Claude: { apiKey: 'y' } }, t2: { OpenAI: { apiKey: 'z', limits: { rpm: 1 } } } }, { tenants: { ana: 't1', bob: 't2' } });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'm'));
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED' });
        await expect(limiter.take(ctxOf('bob'), req('OpenAI', 'm'))).resolves.toBeNull(); // another Tenant: its own bucket
        await expect(limiter.take(ctxOf('ana'), req('Claude', 'c'))).resolves.toBeNull(); // LLM without limits
        await expect(limiter.take(ctxOf('nobody'), req('OpenAI', 'm'))).resolves.toBeNull(); // caller without a Tenant
        expect(lookup).toHaveBeenCalledTimes(2); // Tenants cached

        const broken = new TenantLlmLimiter({ tenantLookup: async () => { throw new Error('db down'); }, callerDirectory: directory({ ana: 't1' }), bucketStore: frozen() });
        await expect(broken.take(ctxOf('ana'), req('OpenAI', 'm'))).resolves.toBeNull();
    });

    test('tpm: takes the estimate, reconcile gives back the difference, refund gives back the estimate', async () => {
        const store = frozen();
        const { limiter } = limiterWith({ t1: { OpenAI: { apiKey: 'x', limits: { tpm: 100000 } } } }, { store });
        const bucket = { key: 'gw:ratelimit:tenant-llm:t1:OpenAI:*:tpm', capacity: 100000, refillPerSecond: 100000 / 60 };
        const r1 = await limiter.take(ctxOf('ana'), req('OpenAI', 'm', 'x'.repeat(400)));
        const estimated = r1.entries[0].cost;
        expect(estimated).toBeGreaterThan(2);
        expect(await store.adjust(bucket, 0)).toBe(100000 - estimated);
        await limiter.reconcile(r1, { inputTokens: 1, outputTokens: 1 });
        expect(await store.adjust(bucket, 0)).toBe(99998);
        const r2 = await limiter.take(ctxOf('ana'), req('OpenAI', 'm', 'x'.repeat(400)));
        await limiter.refund(r2);
        expect(await store.adjust(bucket, 0)).toBe(99998);
    });

    test('store down: open allows, closed → 503 RATE_LIMITS_UNAVAILABLE; invalidate() reloads the Tenant', async () => {
        const broken = { take: async () => { throw new Error('down'); }, adjust: async () => 0 };
        const llms = { t1: { OpenAI: { apiKey: 'x', limits: { rpm: 1 } } } };
        await expect(limiterWith(llms, { store: broken }).limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).resolves.toBeNull();
        await expect(limiterWith(llms, { store: broken, failMode: 'closed' }).limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).rejects.toMatchObject({ httpStatus: 503, code: 'RATE_LIMITS_UNAVAILABLE' });

        const { limiter, lookup } = limiterWith(llms);
        await limiter.take(ctxOf('ana'), req('OpenAI', 'm'));
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED' });
        delete llms.t1.OpenAI.limits;
        limiter.invalidate('t1');
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).resolves.toBeNull(); // reloaded: no limits now
        expect(lookup).toHaveBeenCalledTimes(2);
    });
});

describe('TenantLlmLimiter per Account', () => {
    /** ana and bob share Tenant t1 in different Accounts; carl is in t1 / a1 too. */
    const callers = { ana: { tenantId: 't1', accountId: 'a1' }, carl: { tenantId: 't1', accountId: 'a1' }, bob: { tenantId: 't1', accountId: 'a2' } };
    const dir = { identify: async (ctx) => ({ username: ctx.username, ...(callers[ctx.username] ?? { tenantId: null, accountId: null }) }) };
    function withAccounts({ tenantLlms = {}, accounts = {}, store = frozen(), ...opts } = {}) {
        const accountLookup = jest.fn(async (id) => ({ id, llmLimits: accounts[id] ?? undefined }));
        const limiter = new TenantLlmLimiter({ tenantLookup: async (id) => ({ id, llms: tenantLlms[id] ?? {} }), accountLookup, callerDirectory: dir, bucketStore: store, ...opts });
        return { limiter, accountLookup, store };
    }

    test('an Account limit counts its own users only; 429 ACCOUNT_LLM_RATE_LIMITED with details', async () => {
        const { limiter } = withAccounts({ accounts: { a1: { OpenAI: { rpm: 2, models: { 'gpt-4o': { rpm: 1 } } } } } });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o'));
        await expect(limiter.take(ctxOf('carl'), req('OpenAI', 'gpt-4o'))).rejects.toMatchObject({
            httpStatus: 429, code: 'ACCOUNT_LLM_RATE_LIMITED',
            headers: { 'Retry-After': expect.any(String), 'x-ratelimit-limit-requests': '1' },
            details: { scope: 'account', accountId: 'a1', tenantId: 't1', provider: 'OpenAI', model: 'gpt-4o', limit: 1 },
        });
        await limiter.take(ctxOf('carl'), req('OpenAI', 'gpt-4o-mini')); // the Account total (2) is now used up
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'gpt-4o-mini'))).rejects.toMatchObject({ code: 'ACCOUNT_LLM_RATE_LIMITED', details: { model: null, limit: 2 } });
        await expect(limiter.take(ctxOf('bob'), req('OpenAI', 'gpt-4o'))).resolves.toBeNull(); // another Account, no limits
        await expect(limiter.take(ctxOf('ana'), req('Claude', 'c'))).resolves.toBeNull(); // another LLM
    });

    test('Tenant and Account limits both apply, in one atomic take: a refused call takes nothing', async () => {
        const store = frozen();
        const { limiter } = withAccounts({ store, tenantLlms: { t1: { OpenAI: { apiKey: 'x', limits: { rpm: 3 } } } }, accounts: { a1: { OpenAI: { rpm: 1 } } } });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'm'));
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).rejects.toMatchObject({ code: 'ACCOUNT_LLM_RATE_LIMITED' });
        const tenantBucket = { key: 'gw:ratelimit:tenant-llm:t1:OpenAI:*:rpm', capacity: 3, refillPerSecond: 3 / 60 };
        expect(await store.adjust(tenantBucket, 0)).toBe(2); // only the first call took from the Tenant
        await limiter.take(ctxOf('bob'), req('OpenAI', 'm'));
        await limiter.take(ctxOf('bob'), req('OpenAI', 'm'));
        await expect(limiter.take(ctxOf('bob'), req('OpenAI', 'm'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED' });
    });

    test('tpm reservations of both are reconciled; accounts cached until invalidateAccount()', async () => {
        const store = frozen();
        const accounts = { a1: { OpenAI: { tpm: 100000 } } };
        const { limiter, accountLookup } = withAccounts({ store, accounts, tenantLlms: { t1: { OpenAI: { apiKey: 'x', limits: { tpm: 100000 } } } } });
        const r = await limiter.take(ctxOf('ana'), req('OpenAI', 'm', 'x'.repeat(400)));
        expect(r.entries).toHaveLength(2);
        await limiter.reconcile(r, { inputTokens: 1, outputTokens: 1 });
        expect(await store.adjust({ key: 'gw:ratelimit:account-llm:a1:OpenAI:*:tpm', capacity: 100000, refillPerSecond: 100000 / 60 }, 0)).toBe(99998);
        expect(await store.adjust({ key: 'gw:ratelimit:tenant-llm:t1:OpenAI:*:tpm', capacity: 100000, refillPerSecond: 100000 / 60 }, 0)).toBe(99998);
        await limiter.take(ctxOf('carl'), req('OpenAI', 'm'));
        expect(accountLookup).toHaveBeenCalledTimes(1);
        delete accounts.a1;
        limiter.invalidateAccount('a1');
        expect((await limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).entries).toHaveLength(1); // only the Tenant's now
        expect(accountLookup).toHaveBeenCalledTimes(2);
    });

    test('a failed account lookup leaves only the Tenant limit', async () => {
        const limiter = new TenantLlmLimiter({
            tenantLookup: async (id) => ({ id, llms: { OpenAI: { apiKey: 'x', limits: { rpm: 1 } } } }),
            accountLookup: async () => { throw new Error('db down'); }, callerDirectory: dir, bucketStore: frozen(),
        });
        await limiter.take(ctxOf('ana'), req('OpenAI', 'm'));
        await expect(limiter.take(ctxOf('ana'), req('OpenAI', 'm'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED' });
    });
});

describe('AccountService.setLlmLimits', () => {
    test('stored in llmLimits per LLM, shown by toPublic, removed with null; the LLM must exist on the Tenant', async () => {
        const service = new AccountService(new MemoryAccountRepository(), { hash: (v) => `h(${v})` });
        const account = await service.create('t1', 'acme');
        const tenantLookup = async () => ({ id: 't1', llms: { OpenAI: { apiKey: 'x' } } });
        expect(await service.setLlmLimits(account.id, 'OpenAI', { rpm: 10, models: { 'gpt-4o': { tpm: 500 } } }, { tenantLookup }))
            .toEqual({ adapterId: 'OpenAI', limits: { rpm: 10, tpm: null, models: { 'gpt-4o': { rpm: null, tpm: 500 } } } });
        expect(service.toPublic(await service.get(account.id)).llmLimits).toEqual({ OpenAI: { rpm: 10, tpm: null, models: { 'gpt-4o': { rpm: null, tpm: 500 } } } });
        await expect(service.setLlmLimits(account.id, 'Claude', { rpm: 1 }, { tenantLookup })).rejects.toMatchObject({ httpStatus: 404, code: 'LLM_NOT_CONFIGURED' });
        await expect(service.setLlmLimits(account.id, 'OpenAI', { rpm: 0 }, { tenantLookup })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_LLM_LIMITS' });
        await expect(service.setLlmLimits(account.id, 'a.b', { rpm: 1 }, { tenantLookup })).rejects.toMatchObject({ httpStatus: 400 });
        expect(await service.setLlmLimits(account.id, 'OpenAI', null, { tenantLookup })).toEqual({ adapterId: 'OpenAI', limits: null });
        expect((await service.get(account.id)).llmLimits).toEqual({});
    });

    test('the facade methods are audited', () => {
        const AiGateway = require('../../facade/AiGateway');
        const methods = AuditedFacade.auditedMethods(Object.create(AiGateway.prototype));
        expect(methods).toEqual(expect.arrayContaining(['accountSetLlmLimits', 'accountClearLlmLimits']));
    });
});

describe('TenantService.setLlmLimits', () => {
    test('stored on the LLM entry, listed, kept when the default key is replaced, removed with null', async () => {
        const service = new TenantService(new MemoryTenantRepository(), cipher);
        const tenant = await service.create('acme');
        await service.setLlm(tenant.id, 'OpenAI', 'sk-1');
        expect(await service.setLlmLimits(tenant.id, 'OpenAI', { rpm: 100, models: { 'gpt-4o': { tpm: 5000 } } }))
            .toEqual({ adapterId: 'OpenAI', limits: { rpm: 100, tpm: null, models: { 'gpt-4o': { rpm: null, tpm: 5000 } } } });
        await service.setLlm(tenant.id, 'OpenAI', 'sk-2');
        const [llm] = await service.listLlms(tenant.id);
        expect(llm.limits).toEqual({ rpm: 100, tpm: null, models: { 'gpt-4o': { rpm: null, tpm: 5000 } } });
        expect(JSON.stringify(llm)).not.toContain('sk-');
        expect(await service.setLlmLimits(tenant.id, 'OpenAI', null)).toEqual({ adapterId: 'OpenAI', limits: null });
        expect((await service.listLlms(tenant.id))[0].limits).toBeUndefined();
        await expect(service.setLlmLimits(tenant.id, 'Claude', { rpm: 1 })).rejects.toMatchObject({ httpStatus: 404, code: 'LLM_NOT_CONFIGURED' });
        await expect(service.setLlmLimits(tenant.id, 'OpenAI', { rpm: -1 })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_LLM_LIMITS' });
    });

    test('the facade methods are audited', () => {
        const AiGateway = require('../../facade/AiGateway');
        const methods = AuditedFacade.auditedMethods(Object.create(AiGateway.prototype));
        expect(methods).toEqual(expect.arrayContaining(['tenantSetLlmLimits', 'tenantClearLlmLimits']));
    });
});

describe('LlmCallPipeline with TenantLlmLimiter', () => {
    function setup({ llms, models = {}, sendA, sendB } = {}) {
        const llmProvider = new LlmProvider();
        llmProvider.register({ id: 'A', card: { models: [{ id: 'a-big' }] }, send: sendA ?? jest.fn(async (_k, r) => OK(`A:${r.llm.model}`)) });
        llmProvider.register({ id: 'B', card: { models: [{ id: 'b-big' }] }, send: sendB ?? jest.fn(async (_k, r) => OK(`B:${r.llm.model}`)) });
        const router = new ModelRouter(models, { llmProvider });
        llmProvider.setVirtualModels(router.definitions());
        const store = frozen();
        const limiter = new TenantLlmLimiter({ tenantLookup: async (id) => ({ id, llms: llms[id] ?? {} }), callerDirectory: directory({ ana: 't1' }), bucketStore: store });
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') } })
            .setRouter(router).addStage(new RouterStage(router)).setTenantLlmLimiter(limiter);
        return { pipeline, store, llmProvider };
    }
    const as = (username) => ({ origin: { username } });

    test('the Tenant limit is checked before the provider; other users and LLMs are not affected', async () => {
        const sendA = jest.fn(async (_k, r) => OK(`A:${r.llm.model}`));
        const { pipeline } = setup({ llms: { t1: { A: { apiKey: 'x', limits: { rpm: 2 } } } }, sendA });
        await pipeline.execute(req('A', 'a-big'), as('ana'));
        await pipeline.execute(req('A', 'a-big'), as('ana'));
        await expect(pipeline.execute(req('A', 'a-big'), as('ana'))).rejects.toMatchObject({ httpStatus: 429, code: 'TENANT_LLM_RATE_LIMITED' });
        expect(sendA).toHaveBeenCalledTimes(2);
        await pipeline.execute(req('A', 'a-big'), as('carl')); // no Tenant
        await pipeline.execute(req('B', 'b-big'), as('ana'));  // another LLM
    });

    test('a virtual model falls back to its next candidate when the Tenant has used up an LLM', async () => {
        const { pipeline } = setup({ llms: { t1: { A: { apiKey: 'x', limits: { rpm: 1 } } } }, models: { smart: { targets: ['a-big', 'b-big'] } } });
        expect((await pipeline.execute(req('A', 'smart'), as('ana'))).response.message).toBe('A:a-big');
        expect((await pipeline.execute(req('A', 'smart'), as('ana'))).response.message).toBe('B:b-big');
        const strict = setup({ llms: { t1: { A: { apiKey: 'x', limits: { rpm: 1 } } } }, models: { smart: { targets: ['a-big', 'b-big'], fallbackOn: ['provider_error'] } } });
        await strict.pipeline.execute(req('A', 'smart'), as('ana'));
        await expect(strict.pipeline.execute(req('A', 'smart'), as('ana'))).rejects.toMatchObject({ code: 'TENANT_LLM_RATE_LIMITED' });
    });

    test('tokens: reconciled with the real usage after the call, given back when it fails', async () => {
        const fail = Object.assign(new Error('bad request'), { status: 400 });
        let ok = true;
        const sendA = jest.fn(async () => { if (ok) return OK('fine'); throw fail; });
        const { pipeline, store } = setup({ llms: { t1: { A: { apiKey: 'x', limits: { tpm: 100000 } } } }, sendA });
        const bucket = { key: 'gw:ratelimit:tenant-llm:t1:A:*:tpm', capacity: 100000, refillPerSecond: 100000 / 60 };
        await pipeline.execute(req('A', 'a-big', 'x'.repeat(400)), as('ana'));
        await new Promise(r => setImmediate(r));
        expect(await store.adjust(bucket, 0)).toBe(99998); // usage 1 + 1
        ok = false;
        await expect(pipeline.execute(req('A', 'a-big', 'x'.repeat(400)), as('ana'))).rejects.toMatchObject({ code: 'PROVIDER_REJECTED_REQUEST' });
        expect(sendA).toHaveBeenCalledTimes(2); // the failing call did reach the provider
        await new Promise(r => setImmediate(r));
        expect(await store.adjust(bucket, 0)).toBe(99998); // its estimate came back
    });
});
