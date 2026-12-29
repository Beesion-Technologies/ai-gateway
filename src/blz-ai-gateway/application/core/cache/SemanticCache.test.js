// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ResponseCacheService = require('./ResponseCacheService');
const MemoryResponseCache = require('../../../infraestructure/output/repository/cache/MemoryResponseCache');
const MemoryVectorStore = require('../../../infraestructure/output/repository/cache/MemoryVectorStore');
const QdrantVectorStore = require('../../../infraestructure/output/repository/cache/QdrantVectorStore');
const LlmProvider = require('../LlmProvider');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmRetryPolicy = require('../resilience/LlmRetryPolicy');

/** Toy embeddings: questions about the same topic get the same direction. */
const TOPICS = { horario: [1, 0, 0], horarios: [0.99, 0.05, 0], precio: [0, 1, 0], clima: [0, 0, 1] };
const vectorOf = (text) => TOPICS[Object.keys(TOPICS).find(k => text.toLowerCase().includes(k))] ?? [0.3, 0.3, 0.3];
const embed = jest.fn(async (_model, texts) => texts.map(vectorOf));
const callerDirectory = { identify: async (ctx) => (ctx.caller ??= { username: ctx.username, tenantId: { u1: 'acme', u2: 'acme', u3: 'globex' }[ctx.username] ?? null }) };

function service({ semanticRule = true, ...semantic } = {}) {
    const vectorStore = new MemoryVectorStore();
    const cache = new ResponseCacheService({
        store: new MemoryResponseCache(), callerDirectory,
        rules: [{ models: ['*'], enabled: true, semantic: semanticRule }],
        semantic: { vectorStore, embeddingModel: 'emb', ...semantic },
    });
    return { cache, vectorStore };
}
const ctxOf = (username = 'u1') => ({ username, route: 'llm.call' });
const req = (question, { system = 'Sos un asistente.', history = [], llm = {} } = {}) => ({
    llm: { id: 'Acme', model: 'm', ...llm },
    messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: question }],
});
const answer = (message) => ({ message, toolCalls: [], stopReason: 'end_turn' });

beforeEach(() => embed.mockClear());

describe('MemoryVectorStore', () => {
    test('cosine search inside a namespace, best first, threshold and TTL', async () => {
        let now = 0;
        const s = new MemoryVectorStore({ now: () => now });
        await s.upsert('ns', 'a', [1, 0], 'A', 10);
        await s.upsert('ns', 'b', [0.7, 0.7], 'B', 10);
        await s.upsert('other', 'c', [1, 0], 'C', 10);
        expect((await s.search('ns', [1, 0], { limit: 2 })).map(h => [h.payload, Number(h.score.toFixed(3))])).toEqual([['A', 1], ['B', 0.707]]);
        expect(await s.search('ns', [1, 0], { minScore: 0.9, limit: 5 })).toHaveLength(1);
        now = 11000;
        expect(await s.search('ns', [1, 0])).toEqual([]);
    });
});

describe('QdrantVectorStore (REST)', () => {
    function fakeHttp(routes) {
        const calls = [];
        return { calls, request: async (cfg) => { calls.push(cfg); const r = routes(cfg); if (r instanceof Error) throw r; return { data: r }; } };
    }
    const notFound = () => Object.assign(new Error('404'), { response: { status: 404 } });
    const conn = { url: 'http://qdrant:6333/', apiKey: 'qk' };

    test('search filters by namespace and expiry; a missing collection is an empty result', async () => {
        const http = fakeHttp(() => ({ result: [{ id: 'x', score: 0.97, payload: { value: '{"message":"hi"}' } }] }));
        const store = new QdrantVectorStore(conn, 'Sem', { http, now: () => 5000 });
        expect(await store.search('ns1', [1, 0], { minScore: 0.95 })).toEqual([{ id: 'x', score: 0.97, payload: '{"message":"hi"}' }]);
        expect(http.calls[0]).toMatchObject({ method: 'post', url: 'http://qdrant:6333/collections/Sem/points/search', headers: { 'api-key': 'qk' } });
        expect(http.calls[0].data).toMatchObject({ score_threshold: 0.95, filter: { must: [{ key: 'ns', match: { value: 'ns1' } }, { key: 'expiresAt', range: { gt: 5 } }] } });
        const empty = new QdrantVectorStore(conn, 'Sem', { http: fakeHttp(() => notFound()) });
        expect(await empty.search('ns1', [1, 0])).toEqual([]);
    });

    test('namespaces: facet over ns of live points, filtered by prefix; a missing collection lists nothing', async () => {
        const http = fakeHttp(() => ({ result: { hits: [
            { value: 'knowledge|acme|rrhh', count: 12 }, { value: 'knowledge|globex|x', count: 3 }, { value: 'knowledge|acme|it', count: 1 },
        ] } }));
        const store = new QdrantVectorStore(conn, 'Kn', { http, now: () => 7000 });
        expect(await store.namespaces('knowledge|acme|')).toEqual([
            { namespace: 'knowledge|acme|rrhh', count: 12 }, { namespace: 'knowledge|acme|it', count: 1 },
        ]);
        expect(http.calls[0]).toMatchObject({ method: 'post', url: 'http://qdrant:6333/collections/Kn/facet' });
        expect(http.calls[0].data).toMatchObject({ key: 'ns', exact: true, filter: { must: [{ key: 'expiresAt', range: { gt: 7 } }] } });
        expect(await new QdrantVectorStore(conn, 'Kn', { http: fakeHttp(() => notFound()) }).namespaces('knowledge|acme|')).toEqual([]);
    });

    test('entries: scroll pages of a namespace with only the asked fields, up to the limit', async () => {
        const pages = [
            { result: { points: [{ payload: { value: { docId: 'a', chunk: 0 } } }, { payload: { value: { docId: 'a', chunk: 1 } } }], next_page_offset: 'p2' } },
            { result: { points: [{ payload: { value: { docId: 'b', chunk: 0 } } }], next_page_offset: null } },
        ];
        const http = fakeHttp(() => pages.shift());
        const store = new QdrantVectorStore(conn, 'Kn', { http, now: () => 7000 });
        const r = await store.entries('knowledge|acme|rrhh', { fields: ['docId', 'chunk'], pageSize: 2 });
        expect(r).toEqual({ payloads: [{ docId: 'a', chunk: 0 }, { docId: 'a', chunk: 1 }, { docId: 'b', chunk: 0 }], truncated: false });
        expect(http.calls[0]).toMatchObject({ method: 'post', url: 'http://qdrant:6333/collections/Kn/points/scroll' });
        expect(http.calls[0].data).toMatchObject({ with_payload: ['value.docId', 'value.chunk'], with_vector: false,
            filter: { must: [{ key: 'ns', match: { value: 'knowledge|acme|rrhh' } }, { key: 'expiresAt', range: { gt: 7 } }] } });
        expect(http.calls[0].data.offset).toBeUndefined();
        expect(http.calls[1].data.offset).toBe('p2');

        const more = fakeHttp(() => ({ result: { points: [{ payload: { value: { docId: 'a' } } }, { payload: { value: { docId: 'b' } } }], next_page_offset: 'p9' } }));
        expect(await new QdrantVectorStore(conn, 'Kn', { http: more }).entries('ns', { limit: 1 })).toEqual({ payloads: [{ docId: 'a' }], truncated: true });
        expect(await new QdrantVectorStore(conn, 'Kn', { http: fakeHttp(() => notFound()) }).entries('ns')).toEqual({ payloads: [], truncated: false });
    });

    test('first write creates the collection (cosine, embedding size) and its payload indexes; ids are UUIDs', async () => {
        const http = fakeHttp((cfg) => (cfg.method === 'get' ? notFound() : { result: true }));
        const store = new QdrantVectorStore(conn, 'Sem', { http, now: () => 0 });
        await store.upsert('ns1', 'key1', [0.1, 0.2, 0.3], '{"message":"hi"}', 60);
        expect(http.calls.map(c => `${c.method} ${c.url.replace('http://qdrant:6333/collections/Sem', '')}`)).toEqual([
            'get ', 'put ', 'put /index', 'put /index', 'put /points?wait=false', 'post /points/delete?wait=false',
        ]);
        expect(http.calls[1].data).toEqual({ vectors: { size: 3, distance: 'Cosine' } });
        const point = http.calls[4].data.points[0];
        expect(point.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(point.payload).toEqual({ ns: 'ns1', expiresAt: 60, value: '{"message":"hi"}' });
        expect(() => new QdrantVectorStore(conn, 'bad name')).toThrow(/collection/);
    });
});

describe('ResponseCacheService — semantic', () => {
    test('after an exact miss, a similar question in the same context is a semantic_hit', async () => {
        const { cache } = service();
        const first = await cache.lookup(ctxOf(), req('¿Cuál es el horario de atención?'), 'use', { embed });
        expect(first.status).toBe('miss');
        await cache.store(first, answer('De 9 a 18.'));

        const similar = await cache.lookup(ctxOf('u2'), req('Decime los horarios de atención'), 'use', { embed });
        expect(similar).toMatchObject({ status: 'semantic_hit', response: { message: 'De 9 a 18.' } });
        expect(similar.score).toBeGreaterThan(0.95);

        const unrelated = await cache.lookup(ctxOf(), req('¿Cuál es el precio?'), 'use', { embed });
        expect(unrelated.status).toBe('miss');
    });

    test('the context must match: another system prompt, earlier turns, sampling or tenant → another namespace', async () => {
        const { cache } = service({ maxMessages: 3 });
        const e = await cache.lookup(ctxOf(), req('horario?'), 'use', { embed });
        await cache.store(e, answer('9 a 18'));
        expect((await cache.lookup(ctxOf(), req('horarios?', { system: 'Otro rol.' }), 'use', { embed })).status).toBe('miss');
        expect((await cache.lookup(ctxOf(), req('horarios?', { llm: { maxTokens: 5 } }), 'use', { embed })).status).toBe('miss');
        expect((await cache.lookup(ctxOf('u3'), req('horarios?'), 'use', { embed })).status).toBe('miss');
        const history = [{ role: 'user', content: 'hola' }, { role: 'assistant', content: '¡hola!' }];
        expect((await cache.lookup(ctxOf(), req('horarios?', { history }), 'use', { embed })).status).toBe('miss');
    });

    test('not eligible (no embedding call): long conversations, tool results, non-text questions, rule without semantic', async () => {
        const { cache } = service();
        await cache.lookup(ctxOf(), req('horario?', { history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }), 'use', { embed });
        await cache.lookup(ctxOf(), { llm: { id: 'Acme', model: 'm' }, messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 't' }] }, { role: 'tool', tool_call_id: 't', content: 'r' }] }, 'use', { embed });
        await cache.lookup(ctxOf(), { llm: { id: 'Acme', model: 'm' }, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }, 'use', { embed });
        const { cache: noSemantic } = service({ semanticRule: false });
        await noSemantic.lookup(ctxOf(), req('horario?'), 'use', { embed });
        expect(embed).not.toHaveBeenCalled();
    });

    test('refresh stores (vector included) without reading; a failing embedder is a plain miss', async () => {
        const { cache, vectorStore } = service();
        const r = await cache.lookup(ctxOf(), req('horario?'), 'refresh', { embed });
        expect(r.status).toBe('refresh');
        await cache.store(r, answer('9 a 18'));
        expect((await vectorStore.search(r.semantic.namespace, [1, 0, 0])).length).toBe(1);

        const broken = jest.fn(async () => { throw new Error('embeddings down'); });
        expect((await cache.lookup(ctxOf(), req('precio?'), 'use', { embed: broken })).status).toBe('miss');
    });
});

describe('LlmCallPipeline with the semantic cache', () => {
    test('embeds with the configured model and the caller\'s key; a semantic hit skips the provider', async () => {
        const send = jest.fn(async () => ({ message: 'De 9 a 18.', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5, cacheWriteTokens: 0, cacheReadTokens: 0, total: 55 }, latency: 3 }));
        const embedFn = jest.fn(async (_k, { input }) => ({ data: input.map((t, index) => ({ index, embedding: vectorOf(t) })), usage: { inputTokens: 4 } }));
        const llmProvider = new LlmProvider();
        llmProvider.register({ id: 'Acme', card: { models: [{ id: 'm' }, { id: 'emb', type: 'embedding' }] }, send, embed: embedFn });
        const getApiKey = jest.fn(async () => 'k');
        const { cache } = service();
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKey }, retryPolicy: new LlmRetryPolicy() }).setResponseCache(cache);

        const c1 = { mode: 'use' };
        await pipeline.execute(req('¿Horario de atención?'), { origin: { username: 'u1' } }, { cache: c1 });
        await new Promise(r => setImmediate(r));
        const c2 = { mode: 'use' };
        const { response, context } = await pipeline.execute(req('¿Qué horarios tienen?'), { origin: { username: 'u2' } }, { cache: c2 });

        expect([c1.status, c2.status]).toEqual(['miss', 'semantic_hit']);
        expect(send).toHaveBeenCalledTimes(1);
        expect(response).toMatchObject({ message: 'De 9 a 18.', usage: { total: 0 } });
        expect(context.cacheScore).toBeGreaterThan(0.95);
        expect(embedFn.mock.calls[0][1]).toMatchObject({ model: 'emb', input: ['¿Horario de atención?'] });
        expect(getApiKey).toHaveBeenCalledWith('u2', 'Acme'); // the caller's own key resolution
    });
});
