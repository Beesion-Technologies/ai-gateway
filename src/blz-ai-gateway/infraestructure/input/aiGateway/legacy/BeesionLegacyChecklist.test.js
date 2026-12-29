// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// what can be
// checked without a real provider — the legacy body through the real HTTP adapter, the real
// provider translations, LlmCallPipeline with UsageTags + ConversationMemoryStage and the
// document extraction stage.
const zlib = require('zlib');
const BeesionLegacy = require('./BeesionLegacy');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');
const ClaudeAdapter = require('../../../output/llm/ClaudeAdapter');
const OpenAIAdapter = require('../../../output/llm/OpenAIAdapter');
const BuiltinDocumentExtractor = require('../../../output/documents/BuiltinDocumentExtractor');
const { MemoryConversationMemoryRepository } = require('../../../output/repository/memory/ConversationMemoryRepositories');
const LlmCallPipeline = require('../../../../application/core/llm/LlmCallPipeline');
const DocumentExtractionStage = require('../../../../application/core/llm/DocumentExtractionStage');
const ConversationMemoryStage = require('../../../../application/core/memory/ConversationMemoryStage');

const CFG = {
    enabled: true, retireOn: '2027-06-30', defaultProvider: 'openai',
    providers: {
        openai: { llm: 'OpenAI', chat: 'gpt-4o', stt: 'whisper-1', tts: 'tts-1', sttLlm: 'OpenAiAudio', ttsLlm: 'OpenAiAudio' },
        anthropic: { llm: 'Claude', chat: 'claude-sonnet-4-5' },
    },
};
const MODELS = {
    'gpt-4o': { adapterId: 'OpenAI', type: 'chat' }, 'gpt-4o-mini': { adapterId: 'OpenAI', type: 'chat' },
    'claude-sonnet-4-5': { adapterId: 'Claude', type: 'chat' }, 'claude-haiku-4-5': { adapterId: 'Claude', type: 'chat' },
    'whisper-1': { adapterId: 'OpenAiAudio', type: 'audio' },
};

// A legacy ReAct turn as a client sends it: developer prompt, a tool without `type` in its
// schema, and the previous call / result as JSON envelopes.
const REACT_BODY = {
    messages: [
        { role: 'developer', content: 'reglas' },
        { role: 'user', content: 'saldo de la cuenta 7' },
        { role: 'assistant', content: JSON.stringify({ tool_calls: [{ id: 't1', type: 'function', function: { name: 'saldo', arguments: '{"cuenta":"7"}' } }] }) },
        { role: 'tool', content: JSON.stringify({ tool_call_id: 't1', content: '{"saldo":10}' }) },
    ],
    tools: [{ name: 'saldo', description: 'saldo de una cuenta', inputSchema: { properties: { cuenta: { type: 'string' } }, required: ['cuenta'] } }],
    toolChoice: 'auto',
};

describe('legacy contract through the real provider translations', () => {
    const cfg = BeesionLegacy.normalize(CFG);

    test('Tools legacy / Rol developer: Claude gets an object input_schema, the developer prompt as system and paired tool_use/tool_result', () => {
        const { request } = BeesionLegacy.toCompletion(cfg, 'anthropic', REACT_BODY);
        request.llm = { ...request.llm, id: 'Claude', model: 'claude-sonnet-4-5' };
        const params = new ClaudeAdapter()._buildParams(request);
        expect(params.tools).toHaveLength(1);
        expect(params.tools[0]).toMatchObject({ name: 'saldo', description: 'saldo de una cuenta', input_schema: { type: 'object', properties: { cuenta: { type: 'string' } }, required: ['cuenta'] } });
        expect(JSON.stringify(params.system)).toContain('reglas');
        expect(params.messages.some(m => m.role === 'system' || m.role === 'developer')).toBe(false);
        const blocks = params.messages.flatMap(m => (Array.isArray(m.content) ? m.content : []));
        expect(blocks).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'tool_use', id: 't1', name: 'saldo', input: { cuenta: '7' } }),
            expect.objectContaining({ type: 'tool_result', tool_use_id: 't1' }),
        ]));
    });

    test('Tools legacy / Rol developer: OpenAI gets function tools with an object schema and the tool result answering its call', () => {
        const { request } = BeesionLegacy.toCompletion(cfg, 'openai', REACT_BODY);
        request.llm = { ...request.llm, id: 'OpenAI', model: 'gpt-4o' };
        const params = new OpenAIAdapter()._buildParams(request);
        expect(params.tools[0]).toMatchObject({ type: 'function', function: { name: 'saldo', parameters: { type: 'object', required: ['cuenta'] } } });
        expect(params.tool_choice).toBe('auto');
        expect(params.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
        expect(params.messages[2].tool_calls[0]).toMatchObject({ id: 't1', function: { name: 'saldo' } });
        expect(params.messages[3]).toMatchObject({ tool_call_id: 't1', content: '{"saldo":10}' });
    });
});

describe('internal and memory through LlmCallPipeline (UsageTags + ConversationMemoryStage)', () => {
    function pipeline() {
        const repo = new MemoryConversationMemoryRepository();
        const sent = [];
        const llmProvider = { send: jest.fn(async (req) => { sent.push(req.messages); return { message: `r${sent.length}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }; }) };
        const p = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'k', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'k' } })
            .setUsageTags({ internalRoles: ['portal'] });
        p.addStage(new ConversationMemoryStage({ repository: repo }));
        return { p, repo, sent };
    }
    const cfg = BeesionLegacy.normalize(CFG);
    const legacy = (body) => { const { request } = BeesionLegacy.toCompletion(cfg, undefined, body); request.llm = { ...request.llm, id: 'OpenAI', model: 'gpt-4o' }; return request; };
    const turn = { useMemory: true, sessionId: 'conv-1', messages: [{ role: 'user', content: 'hola' }] };
    const audit = { ...turn, internal: true, messages: [{ role: 'user', content: 'evaluá la conversación' }] };

    test('internal: from the portal (internalUsageRoles) the usage record is internal and the turn is not saved', async () => {
        const { p, repo, sent } = pipeline();
        const ana = { origin: { username: 'ana', roles: ['agent'] } };
        await p.execute(legacy(turn), ana);
        // the same caller with an internalUsageRoles role (memory is per username + sessionId)
        const portal = { origin: { username: 'ana', roles: ['portal'] } };
        const { context } = await p.execute(legacy(audit), portal);
        expect(context.internal).toBe(true);
        expect(sent[1].map(m => m.content)).toEqual(['hola', 'r1', 'evaluá la conversación']); // the history was read
        expect(await repo.last('ana|conv-1', 10)).toHaveLength(2); // the evaluation was not stored
    });

    test('internal: from another service the internal tag is ignored (usage counts it); the memory is still only read', async () => {
        const { p, repo } = pipeline();
        const svc = { origin: { username: 'svc-client', roles: ['service'] } };
        await p.execute(legacy(turn), svc);
        const { context } = await p.execute(legacy(audit), svc);
        expect(context.internal).toBe(false);
        expect(await repo.last('svc-client|conv-1', 10)).toHaveLength(2);
    });

    test('sessionId sin memoria: the session reaches the call context (usage record) and nothing is stored', async () => {
        const { p, repo } = pipeline();
        const { context } = await p.execute(legacy({ sessionId: 'main-9', parentSessionId: 'p-1', messages: [{ role: 'user', content: 'x' }] }), { origin: { username: 'ana' } });
        expect(context).toMatchObject({ sessionId: 'main-9', parentSessionId: 'p-1' });
        expect(await repo.sessions({ username: 'ana', limit: 10 })).toEqual([]);
    });
});

// ─── A minimal real .docx (stored zip) without extra dependencies ───────────
function zip(files) {
    const crc = (buf) => zlib.crc32(buf) >>> 0;
    const local = []; const central = []; let offset = 0;
    for (const [name, text] of Object.entries(files)) {
        const data = Buffer.from(text); const n = Buffer.from(name);
        const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc(data), 14);
        h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
        local.push(h, n, data);
        const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc(data), 16);
        c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
        central.push(c, n);
        offset += 30 + n.length + data.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, cd, end]);
}
const DOCX = zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Contrato de servicio 42</w:t></w:r></w:p></w:body></w:document>',
});

describe('input_document', () => {
    const cfg = BeesionLegacy.normalize(CFG);
    const provider = { modelCapabilities: (id) => (id === 'Claude' ? ['vision', 'file'] : null) };
    const stage = new DocumentExtractionStage({ extractor: new BuiltinDocumentExtractor(), llmProvider: provider });
    const body = {
        messages: [{ role: 'user', content: [
            { type: 'text', text: 'resumí' },
            { type: 'input_document', document: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: DOCX.toString('base64'), filename: 'contrato.docx' } },
            { type: 'input_document', document: { mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 x').toString('base64'), filename: 'anexo.pdf' } },
        ] }],
    };

    test('input_document: to a model with `file` the PDF goes native and the .docx is extracted', async () => {
        const { request } = BeesionLegacy.toCompletion(cfg, 'anthropic', body);
        const ctx = { route: 'beesion.completions', request: { ...request, llm: { id: 'Claude', model: 'claude-sonnet-4-5' } } };
        await stage.before(ctx);
        const content = ctx.request.messages[0].content;
        expect(content[1]).toEqual({ type: 'text', text: expect.stringMatching(/^\[Document: contrato\.docx\]\n.*Contrato de servicio 42/s) });
        expect(content[2]).toMatchObject({ type: 'file', file: { filename: 'anexo.pdf' } });
    });

    test('input_document: to a model without `file` everything is extracted (an unreadable PDF is a typed 422)', async () => {
        const { request } = BeesionLegacy.toCompletion(cfg, 'openai', { messages: [{ role: 'user', content: [body.messages[0].content[1]] }] });
        const ctx = { route: 'beesion.completions', request: { ...request, llm: { id: 'Self', model: 'llama' } } };
        await stage.before(ctx);
        expect(ctx.request.messages[0].content[0].text).toMatch(/Contrato de servicio 42/);
        const pdf = BeesionLegacy.toCompletion(cfg, 'openai', { messages: [{ role: 'user', content: [body.messages[0].content[2]] }] }).request;
        await expect(stage.before({ route: 'beesion.completions', request: { ...pdf, llm: { id: 'Self', model: 'llama' } } })).rejects.toMatchObject({ httpStatus: 422 });
    });
});

describe('legacy routes (real HTTP adapter)', () => {
    let adapter, base, ai, logSpy;
    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        ai = {
            beesionLegacy: CFG,
            llmResolveModel: jest.fn(async (m) => { const t = MODELS[m]; if (!t) throw Object.assign(new Error('nf'), { httpStatus: 404 }); return { id: m, providerModel: m, ...t }; }),
            llmCall: jest.fn(async (req) => (req.audio ? { message: 'transcrito' } : { message: `ok ${req.llm.id}/${req.llm.model}`, toolCalls: [] })),
            llmStream: jest.fn(),
            llmSpeak: jest.fn(),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); jest.restoreAllMocks(); });

    const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    test('providerId → LLM y modelo por defecto: the provider\'s chat model, the client\'s model when sent, never another provider\'s', async () => {
        const msg = { messages: [{ role: 'user', content: 'hola' }] };
        expect((await (await post('/completions?providerId=openai', msg)).json()).response).toBe('ok OpenAI/gpt-4o');
        expect((await (await post('/completions?providerId=anthropic', msg)).json()).response).toBe('ok Claude/claude-sonnet-4-5');
        expect((await (await post('/completions?providerId=ANTHROPIC', { ...msg, model: 'claude-haiku-4-5' })).json()).response).toBe('ok Claude/claude-haiku-4-5');
        const wrong = await post('/completions?providerId=anthropic', { ...msg, model: 'gpt-4o' });
        expect(wrong.status).toBe(400);
        expect(await wrong.json()).toMatchObject({ code: 'AI_MODEL_NOT_FOUND' });
    });

    test('Tools legacy: a tool call comes back in the old envelope over HTTP', async () => {
        ai.llmCall.mockResolvedValueOnce({ message: null, toolCalls: [{ id: 't1', name: 'saldo', input: { cuenta: '7' } }] });
        const res = await post('/completions?providerId=anthropic', REACT_BODY);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            response: { index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'saldo', arguments: '{"cuenta":"7"}' } }] } },
            messageId: null, requestLogId: null,
        });
        const sent = ai.llmCall.mock.calls.at(-1)[0];
        expect(sent.llm).toMatchObject({ id: 'Claude', model: 'claude-sonnet-4-5' });
        expect(sent.messages[0].role).toBe('system');
    });

    test('Nota de voz de WhatsApp: OGG/Opus without extension as application/octet-stream reaches the provider as audio/ogg, with the language', async () => {
        ai.llmCall.mockClear();
        const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60, 1)]);
        const form = new FormData();
        form.append('file', new Blob([ogg], { type: 'application/octet-stream' }), 'blob');
        form.append('language', 'es');
        const res = await fetch(`${base}/audio/transcription`, { method: 'POST', body: form });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ text: 'transcrito' });
        const [request, , opts] = ai.llmCall.mock.calls[0];
        expect(request.llm).toEqual({ id: 'OpenAiAudio', model: 'whisper-1' });
        expect(request.audio).toEqual({ language: 'es' });
        expect(request.messages[0].content[0]).toEqual({ type: 'file', file: { filename: 'blob.ogg', file_data: `data:audio/ogg;base64,${ogg.toString('base64')}` } });
        expect(opts.route).toBe('openai.audio.transcriptions');
        expect(res.headers.get('deprecation')).toBe('true');
    });

    test('legacy STT: no file → 400 in the legacy shape, provider never called', async () => {
        ai.llmCall.mockClear();
        const form = new FormData();
        form.append('language', 'es');
        const res = await fetch(`${base}/audio/transcription`, { method: 'POST', body: form });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: expect.any(String), message: expect.stringMatching(/file/) });
        expect(ai.llmCall).not.toHaveBeenCalled();
    });
});
