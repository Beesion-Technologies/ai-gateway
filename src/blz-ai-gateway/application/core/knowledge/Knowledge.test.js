// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const KnowledgeService = require('./KnowledgeService');
const KnowledgeMcpServer = require('./KnowledgeMcpServer');
const MemoryVectorStore = require('../../../infraestructure/output/repository/cache/MemoryVectorStore');
const McpInProcessClient = require('../../../infraestructure/output/mcpClient/McpInProcessClient');

// Bag-of-words embedding over a tiny vocabulary: enough for cosine ranking in tests.
const VOCAB = ['vacaciones', 'días', 'sueldo', 'pago', 'mensual', 'servidor', 'reinicio', 'contraseña'];
const embedOf = (t) => VOCAB.map(w => (t.toLowerCase().match(new RegExp(w, 'g')) ?? []).length + 0.01);

function setup() {
    const calls = [];
    const tenants = { ana: 'acme', beto: 'globex' };
    const service = new KnowledgeService({
        vectorStore: new MemoryVectorStore({ maxPerNamespace: 10000 }),
        embed: async (texts, md, route) => { calls.push({ n: texts.length, user: md.origin.username, route }); return texts.map(embedOf); },
        tenantOf: async (md) => tenants[md?.origin?.username] ?? null,
        chunkChars: 120, chunkOverlap: 20, minScore: 0.3,
    });
    return { service, calls };
}
const md = (username) => ({ origin: { username, roles: [] } });

describe('knowledge', () => {
    test('chunking packs paragraphs up to the size and cuts long ones on words', () => {
        const chunks = KnowledgeService.chunkText('uno dos.\n\ntres cuatro.\n\n' + 'palabra '.repeat(40), 60, 10);
        expect(chunks.every(c => c.length <= 60)).toBe(true);
        expect(chunks[0]).toBe('uno dos.\n\ntres cuatro.');
        expect(chunks.length).toBeGreaterThan(3);
    });

    test('ingest embeds through the caller; search ranks within the caller\'s Tenant only', async () => {
        const { service, calls } = setup();
        await service.ingest({ collection: 'rrhh', documents: [
            { id: 'vac', title: 'Vacaciones', text: 'Las vacaciones son 20 días por año. Los días se piden con 15 días de anticipación.' },
            { id: 'pay', title: 'Pago', text: 'El sueldo se paga mensual, el pago es el último día hábil.' },
        ] }, md('ana'));
        expect(calls[0]).toMatchObject({ user: 'ana', route: 'knowledge.ingest' });
        const r = await service.search({ collection: 'rrhh', query: '¿cuántos días de vacaciones tengo?', k: 2 }, md('ana'));
        expect(r.results[0]).toMatchObject({ docId: 'vac', title: 'Vacaciones' });
        expect(calls.at(-1)).toMatchObject({ route: 'knowledge.search' });
        // another Tenant, same collection name: nothing
        expect((await service.search({ collection: 'rrhh', query: 'vacaciones días' }, md('beto'))).results).toEqual([]);
    });

    test('re-ingesting a document replaces its chunks; delete removes a document or the collection', async () => {
        const { service } = setup();
        await service.ingest({ collection: 'it', documents: [{ id: 'srv', text: 'El servidor se reinicio los domingos. reinicio servidor' }] }, md('ana'));
        await service.ingest({ collection: 'it', documents: [{ id: 'srv', text: 'Cambio de contraseña cada 90 días. contraseña' }] }, md('ana'));
        expect((await service.search({ collection: 'it', query: 'reinicio del servidor' }, md('ana'))).results).toEqual([]);
        expect((await service.search({ collection: 'it', query: 'contraseña' }, md('ana'))).results).toHaveLength(1);
        await service.remove({ collection: 'it', documentId: 'srv' }, md('ana'));
        expect((await service.search({ collection: 'it', query: 'contraseña' }, md('ana'))).results).toEqual([]);
        await expect(service.search({ collection: '../x', query: 'a' }, md('ana'))).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('as an in-process MCP server: tools listed, results as MCP content, errors as isError', async () => {
        const { service } = setup();
        const client = new McpInProcessClient(new KnowledgeMcpServer(service));
        await client.connect();
        expect((await client.listTools()).tools.map(t => t.name)).toEqual(['knowledge_search', 'knowledge_list', 'knowledge_ingest', 'knowledge_delete']);
        await client.callTool('knowledge_ingest', { collection: 'rrhh', documents: [{ id: 'pay', title: 'Pago', text: 'El sueldo se paga mensual.' }] }, { metadata: md('ana') });
        const res = await client.callTool('knowledge_search', { collection: 'rrhh', query: 'pago del sueldo' }, { metadata: md('ana') });
        expect(res.content[0].text).toMatch(/\[1\] Pago/);
        expect(res.structuredContent.results[0].docId).toBe('pay');
        expect(await client.callTool('knowledge_search', { collection: 'rrhh' }, { metadata: md('ana') })).toMatchObject({ isError: true });
    });

    test('list: the caller\'s collections, then the documents of one; never another Tenant\'s, and nothing is embedded', async () => {
        const { service, calls } = setup();
        await service.ingest({ collection: 'rrhh', documents: [
            { id: 'vac', title: 'Vacaciones', text: 'Las vacaciones son 20 días.\n\n' + 'días de vacaciones '.repeat(12), metadata: { lang: 'es' } },
            { id: 'pay', title: 'Pago', text: 'El sueldo se paga mensual.' },
        ] }, md('ana'));
        await service.ingest({ collection: 'it', documents: [{ id: 'srv', text: 'El servidor se reinicio.' }] }, md('ana'));
        await service.ingest({ collection: 'secret', documents: [{ id: 'x', text: 'contraseña' }] }, md('beto'));
        const embedded = calls.length;

        const all = await service.list({}, md('ana'));
        expect(all.collections.map(c => c.name)).toEqual(['it', 'rrhh']);
        expect(all.collections.find(c => c.name === 'rrhh').chunks).toBeGreaterThan(2);

        const rrhh = await service.list({ collection: 'rrhh' }, md('ana'));
        expect(rrhh.documents.map(d => d.id)).toEqual(['pay', 'vac']);
        expect(rrhh.documents[1]).toMatchObject({ title: 'Vacaciones', metadata: { lang: 'es' } });
        expect(rrhh.documents[1].chunks).toBeGreaterThan(1);
        expect(rrhh).toMatchObject({ collection: 'rrhh', truncated: false });
        expect(rrhh.chunks).toBe(rrhh.documents.reduce((n, d) => n + d.chunks, 0));

        expect((await service.list({}, md('beto'))).collections.map(c => c.name)).toEqual(['secret']);
        expect((await service.list({ collection: 'rrhh' }, md('beto'))).documents).toEqual([]);
        expect(calls.length).toBe(embedded);
        await expect(service.list({ collection: '../x' }, md('ana'))).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('list over a store that cannot list → 501; as a tool it is an isError result', async () => {
        const store = new MemoryVectorStore();
        store.namespaces = async () => null;
        store.entries = async () => null;
        const service = new KnowledgeService({ vectorStore: store, embed: async (t) => t.map(embedOf) });
        await expect(service.list({}, md('ana'))).rejects.toMatchObject({ httpStatus: 501, code: 'KNOWLEDGE_LISTING_UNSUPPORTED' });
        await expect(service.list({ collection: 'rrhh' }, md('ana'))).rejects.toMatchObject({ httpStatus: 501 });
        const res = await new KnowledgeMcpServer(service).callTool('knowledge_list', {}, md('ana'));
        expect(res).toMatchObject({ isError: true, _meta: { httpStatus: 501 } });
    });

    test('knowledge_list as a tool: text and structured content', async () => {
        const { service } = setup();
        const server = new KnowledgeMcpServer(service);
        await server.callTool('knowledge_ingest', { collection: 'rrhh', documents: [{ id: 'pay', title: 'Pago', text: 'El sueldo se paga mensual.' }] }, md('ana'));
        const cols = await server.callTool('knowledge_list', {}, md('ana'));
        expect(cols.content[0].text).toBe('rrhh (1 chunks)');
        const docs = await server.callTool('knowledge_list', { collection: 'rrhh' }, md('ana'));
        expect(docs.content[0].text).toBe('pay — Pago (1 chunks)');
        expect(docs.structuredContent.documents).toEqual([{ id: 'pay', title: 'Pago', chunks: 1, metadata: null }]);
        expect((await server.callTool('knowledge_list', { collection: 'nada' }, md('ana'))).content[0].text).toBe('No documents.');
    });
});
