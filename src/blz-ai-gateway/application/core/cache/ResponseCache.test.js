// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ResponseCacheService = require('./ResponseCacheService');
const MemoryResponseCache = require('../../../infraestructure/output/repository/cache/MemoryResponseCache');
const LlmProvider = require('../LlmProvider');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');
const UsageStage = require('../usage/UsageStage');
const UsageService = require('../usage/UsageService');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const USAGE = { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 0, cacheReadTokens: 0, total: 120 };
const ENABLED = [{ models: ['*'], enabled: true }];

/** Tenant per username: u1, u2 → acme; u3 → globex. */
const callerDirectory = {
    identify: async (ctx) => (ctx.caller ??= { username: ctx.username, tenantId: { u1: 'acme', u2: 'acme', u3: 'globex' }[ctx.username] ?? null }),
};

function service(opts = {}) {
    const store = opts.store ?? new MemoryResponseCache();
    return { store, cache: new ResponseCacheService({ store, callerDirectory, rules: ENABLED, ...opts }) };
}

const ctxOf = (username, route = 'llm.call') => ({ username, route, metadata: { origin: { username } } });
const req = (content, llm = {}) => ({ llm: { id: 'Acme', model: 'm', ...llm }, messages: [{ role: 'user', content }] });

describe('ResponseCacheService', () => {
    test('rules: the last matching one decides; no enabled rule → not applicable (null)', async () => {
        const { cache } = service({ rules: [
            { models: ['*'], enabled: false },
            { tenants: ['acme'], models: ['m'], enabled: true, ttlSeconds: 60 },
            { routes: ['a2a.turn'], enabled: false },
        ] });
        expect(await cache.lookup(ctxOf('u1'), req('x'))).toMatchObject({ status: 'miss', ttlSeconds: 60 });
        expect(await cache.lookup(ctxOf('u3'), req('x'))).toBeNull();                 // other tenant
        expect(await cache.lookup(ctxOf('u1', 'a2a.turn'), req('x'))).toBeNull();     // agent turns off
        expect(() => ResponseCacheService.normalizeRules([{ models: ['m'] }])).toThrow(/enabled/);
        const once = ResponseCacheService.normalizeRules([{ models: 'm', enabled: true }]);
        expect(ResponseCacheService.normalizeRules(once)).toEqual(once); // idempotent (the factory normalizes first)
        expect(() => ResponseCacheService.normalizeRules([{ enabled: true, ttlSeconds: 0 }])).toThrow(/ttlSeconds/);
    });

    test('rules by LLM: every model of that LLM; a later tenant + LLM rule overrides it', async () => {
        const { cache } = service({ rules: [
            { llms: ['Acme'], enabled: true, ttlSeconds: 120 },
            { tenants: ['acme'], llms: ['Acme'], enabled: false },
        ] });
        expect(await cache.lookup(ctxOf('u3'), req('x', { model: 'any-model' }))).toMatchObject({ status: 'miss', ttlSeconds: 120 });
        expect(await cache.lookup(ctxOf('u3'), req('x', { id: 'Other' }))).toBeNull();   // another LLM
        expect(await cache.lookup(ctxOf('u1'), req('x'))).toBeNull();                    // tenant acme turned it off
        expect(ResponseCacheService.normalizeRules([{ llms: 'Acme', enabled: true }])[0].llms).toEqual(['Acme']);
    });

    test('key: same for every user of a tenant, different across tenants; identity/transport fields ignored', () => {
        const k = (tenantId, request) => ResponseCacheService.key({ tenantId, adapterId: 'Acme', model: 'm', request });
        expect(k('acme', { ...req('x'), stream: true, llm: { id: 'Acme', model: 'm', username: 'u1' } }))
            .toBe(k('acme', { ...req('x'), llm: { id: 'Acme', model: 'm', username: 'u2' } }));
        expect(k('acme', req('x'))).not.toBe(k('globex', req('x')));
        expect(k('acme', req('x', { maxTokens: 10 }))).not.toBe(k('acme', req('x', { maxTokens: 11 })));
        // key order doesn't matter
        expect(k('acme', { messages: [{ content: 'x', role: 'user' }], llm: {} })).toBe(k('acme', { llm: {}, messages: [{ role: 'user', content: 'x' }] }));
    });

    test('modes: bypass never reads, refresh never reads but writes; temperature > 0 bypasses unless allowed', async () => {
        const { cache } = service();
        const miss = await cache.lookup(ctxOf('u1'), req('x'));
        await cache.store(miss, { message: 'hola', toolCalls: [], stopReason: 'end_turn', usage: USAGE });
        expect((await cache.lookup(ctxOf('u1'), req('x'))).status).toBe('hit');
        expect((await cache.lookup(ctxOf('u1'), req('x'), 'bypass')).status).toBe('bypass');
        const refresh = await cache.lookup(ctxOf('u1'), req('x'), 'refresh');
        expect(refresh.status).toBe('refresh');
        await cache.store(refresh, { message: 'nuevo', toolCalls: [], stopReason: 'end_turn' });
        expect((await cache.lookup(ctxOf('u1'), req('x'))).response.message).toBe('nuevo');

        expect((await cache.lookup(ctxOf('u1'), req('x', { temperature: 0.7 }))).status).toBe('bypass');
        expect((await cache.lookup(ctxOf('u1'), req('x', { temperature: 0 }))).status).toBe('miss');
        const { cache: lenient } = service({ allowNonDeterministic: true });
        expect((await lenient.lookup(ctxOf('u1'), req('x', { temperature: 0.7 }))).status).toBe('miss');
    });

    test('only clean, small answers are stored; a store that fails is a miss, never an error', async () => {
        const { cache, store } = service({ maxEntryBytes: 100 });
        const entry = await cache.lookup(ctxOf('u1'), req('x'));
        expect(await cache.store(entry, { message: 'x', stopReason: 'input_required' })).toBe(false);
        expect(await cache.store(entry, { message: 'x'.repeat(200), stopReason: 'end_turn' })).toBe(false);
        expect(await cache.store(entry, { message: 'ok', stopReason: 'end_turn', usage: USAGE })).toBe(true);
        expect(JSON.parse(await store.get(entry.key))).toEqual({ message: 'ok', toolCalls: [], stopReason: 'end_turn' }); // no usage/latency kept

        const broken = { get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } };
        const { cache: c2 } = service({ store: broken });
        const e2 = await c2.lookup(ctxOf('u1'), req('x'));
        expect(e2.status).toBe('miss');
        expect(await c2.store(e2, { message: 'ok', stopReason: 'end_turn' })).toBe(false);
    });

    test('MemoryResponseCache: TTL and LRU eviction', async () => {
        let now = 0;
        const m = new MemoryResponseCache({ maxEntries: 2, now: () => now });
        await m.set('a', '1', 10); await m.set('b', '2', 10);
        await m.get('a');            // a is now the most recent
        await m.set('c', '3', 10);   // evicts b
        expect(await m.get('b')).toBeNull();
        expect(await m.get('a')).toBe('1');
        now = 11000;
        expect(await m.get('a')).toBeNull();
    });
});

describe('LlmCallPipeline with the response cache', () => {
    /**
     * Fake Secure Data guard: every e-mail becomes <EMAIL_1> for the provider, and comes
     * back as the CURRENT caller's e-mail on restore — like ANONYMIZE with a per-call session.
     */
    const guard = {
        protect: async (request) => {
            const email = JSON.stringify(request.messages).match(/[\w.]+@[\w.]+/)?.[0] ?? null;
            const messages = request.messages.map(m => ({ ...m, content: m.content.replace(email, '<EMAIL_1>') }));
            return { request: { ...request, messages }, redactedRequest: { ...request, messages }, session: { email } };
        },
        restore: async (response, session) => {
            const restored = { ...response, message: response.message?.replace('<EMAIL_1>', session.email) };
            return { response: restored, redactedResponse: response };
        },
        streamRestorer: (session) => ({ push: async (t) => t.replace('<EMAIL_1>', session.email), finish: async (r) => ({ text: '', response: { ...r, message: r.message?.replace('<EMAIL_1>', session.email) }, redactedResponse: r }) }),
    };

    function setup() {
        const send = jest.fn(async (_k, request) => ({ message: `Escribile a ${request.messages[0].content.match(/<EMAIL_1>/)?.[0]}`, toolCalls: [], stopReason: 'end_turn', usage: USAGE, latency: 5 }));
        const llmProvider = new LlmProvider();
        llmProvider.register({ id: 'Acme', card: { models: [{ id: 'm' }] }, send });
        const repository = new MemoryUsageRepository();
        const usage = new UsageService({ repository, flushMs: 0 });
        const { cache } = service();
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, secureDataGuard: guard, retryPolicy: new LlmRetryPolicy(), stages: [new UsageStage(usage)] })
            .setResponseCache(cache);
        return { send, pipeline, usage, repository };
    }

    test('a hit skips the provider, is restored with the current caller\'s values and costs no tokens', async () => {
        const { send, pipeline, usage, repository } = setup();
        const c1 = { mode: 'use' };
        const first = await pipeline.execute(req('mail ana@acme.com'), { origin: { username: 'u1' } }, { cache: c1 });
        expect(c1.status).toBe('miss');
        expect(first.response.message).toBe('Escribile a ana@acme.com');
        await new Promise(r => setImmediate(r)); // the store is off the response path

        const c2 = { mode: 'use' };
        const second = await pipeline.execute(req('mail beto@acme.com'), { origin: { username: 'u2' } }, { cache: c2 });
        expect(c2.status).toBe('hit');
        expect(send).toHaveBeenCalledTimes(1);
        expect(second.response.message).toBe('Escribile a beto@acme.com'); // never ana's
        expect(second.response.usage.total).toBe(0);

        // another tenant never sees acme's entries
        const c3 = { mode: 'use' };
        await pipeline.execute(req('mail carla@globex.com'), { origin: { username: 'u3' } }, { cache: c3 });
        expect(c3.status).toBe('miss');
        expect(send).toHaveBeenCalledTimes(2);

        await usage.flush();
        const records = (await repository.query({})).records;
        expect(records.map(r => r.cache).sort()).toEqual(['hit', 'miss', 'miss']);
        expect(records.find(r => r.cache === 'hit')).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    });

    test('streams: a miss is stored when done, a hit is replayed as a stream', async () => {
        const { send, pipeline } = setup();
        const drain = async (events) => { let text = ''; let done; for await (const e of events) { if (e.type === 'text') text += e.text; else done = e.response; } return { text, done }; };
        const c1 = { mode: 'use' };
        await drain(await pipeline.stream(req('mail ana@acme.com'), { origin: { username: 'u1' } }, { cache: c1 }));
        expect(c1.status).toBe('miss');
        await new Promise(r => setImmediate(r));

        const c2 = { mode: 'use' };
        const { text, done } = await drain(await pipeline.stream(req('mail beto@acme.com'), { origin: { username: 'u2' } }, { cache: c2 }));
        expect(c2.status).toBe('hit');
        expect(send).toHaveBeenCalledTimes(1); // the stream fell back to send() once, then the cache
        expect(text).toBe('Escribile a beto@acme.com');
        expect(done.message).toBe('Escribile a beto@acme.com');
    });

    test('without a cache configured nothing changes (status stays null)', async () => {
        const { pipeline } = setup();
        pipeline.setResponseCache(null);
        const c = { mode: 'use' };
        await pipeline.execute(req('x'), { origin: { username: 'u1' } }, { cache: c });
        expect(c.status).toBeUndefined();
    });
});
