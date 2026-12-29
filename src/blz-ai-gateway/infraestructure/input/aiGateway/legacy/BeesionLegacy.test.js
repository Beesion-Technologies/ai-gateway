// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const BeesionLegacy = require('./BeesionLegacy');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');

const CFG = {
    enabled: true, retireOn: '2027-06-30', defaultProvider: 'openai',
    providers: {
        openai: { llm: 'OpenAI', chat: 'gpt-4o', stt: 'whisper-1', tts: 'tts-1', sttLlm: 'OpenAiAudio', ttsLlm: 'OpenAiAudio' },
        azure: { llm: 'AzureOpenAI', chat: 'gpt-4o' },
    },
};
const MODELS = {
    'gpt-4o': { adapterId: 'OpenAI', type: 'chat' }, 'AzureOpenAI/gpt-4o': { adapterId: 'AzureOpenAI', providerModel: 'gpt-4o', type: 'chat' },
    'whisper-1': { adapterId: 'OpenAiAudio', type: 'audio' }, 'tts-1': { adapterId: 'OpenAiAudio', type: 'speech' },
};

describe('BeesionLegacy mapping', () => {
    const cfg = BeesionLegacy.normalize(CFG);

    test('tools, toolChoice, responseFormat, documents, tool envelopes and memory', () => {
        const { model, request } = BeesionLegacy.toCompletion(cfg, undefined, {
            maxTokens: 50, temperature: 0.2,
            tools: [{ name: 'end_conversation', description: 'end', inputSchema: { type: 'object', properties: {} } }], toolChoice: 'auto',
            responseFormat: { type: 'json_schema', name: 'r', schema: { type: 'object', properties: { a: { type: 'string' } } } },
            useMemory: true, sessionId: 's-1', parentSessionId: 'p-1', options: { topK: 8 },
            clientAppKey: 'portal', partyId: '123',
            messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: [{ type: 'text', text: 'lee' }, { type: 'input_document', document: { mimeType: 'application/pdf', dataBase64: 'JVBE', filename: 'a.pdf' } }] },
                { role: 'assistant', content: JSON.stringify({ tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] }) },
                { role: 'tool', content: JSON.stringify({ tool_call_id: 't1', content: 'ok' }) },
            ],
        });
        expect(model).toBe('gpt-4o');
        expect(request.llm).toEqual({ model: 'gpt-4o', maxTokens: 50, temperature: 0.2 });
        expect(request.tools[0]).toEqual({ type: 'function', function: { name: 'end_conversation', description: 'end', parameters: { type: 'object', properties: {} } } });
        expect(request.tool_choice).toBe('auto');
        expect(request.responseFormat).toMatchObject({ type: 'json_schema', json_schema: { name: 'r', strict: false } }); // strict only when asked (schemas without additionalProperties:false would be a 400)
        expect(request.memory).toEqual({ sessionId: 's-1', parentSessionId: 'p-1', topK: 8 });
        expect(request.messages[1].content[1]).toEqual({ type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBE' } });
        expect(request.messages[2]).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] });
        expect(request.messages[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: 'ok' });
        expect(request.clientAppKey).toBeUndefined();
    });

    test('developer role → system; a tool inputSchema without type → object schema; strict only when asked (#8, #36)', () => {
        const { request } = BeesionLegacy.toCompletion(cfg, undefined, {
            messages: [{ role: 'developer', content: 'rules' }, { role: 'user', content: 'hola' }],
            tools: [{ name: 'lookup', inputSchema: { properties: { id: { type: 'string' } }, required: ['id'] } }],
            responseFormat: { type: 'json_schema', name: 'r', strict: true, schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false } },
        });
        expect(request.messages[0]).toEqual({ role: 'system', content: 'rules' });
        expect(request.tools[0].function.parameters).toEqual({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] });
        expect(request.responseFormat).toMatchObject({ type: 'json_schema', json_schema: { name: 'r', strict: true } });
    });

    test('legacy memory options (filters.roles, options.order) are accepted and ignored', () => {
        const { request } = BeesionLegacy.toCompletion(cfg, undefined, {
            useMemory: true, sessionId: 's-1', filters: { roles: ['user', 'assistant', 'tool'] }, options: { topK: 5, order: 'asc' },
            messages: [{ role: 'user', content: 'hola' }, { role: 'system', content: 'sys' }],
        });
        expect(request.memory).toEqual({ sessionId: 's-1', topK: 5 });
        expect(request).not.toHaveProperty('filters');
        expect(request.messages.map(m => m.role)).toEqual(['user', 'system']);
    });

    test('sessionId without memory attributes the call; internal reads the memory without writing it', () => {
        const msg = [{ role: 'user', content: 'hola' }];
        const plain = BeesionLegacy.toCompletion(cfg, undefined, { sessionId: 's-1', parentSessionId: 'p-1', messages: msg }).request;
        expect(plain.memory).toBeUndefined();
        expect(plain.session).toEqual({ sessionId: 's-1', parentSessionId: 'p-1' });
        const audit = BeesionLegacy.toCompletion(cfg, undefined, { useMemory: true, sessionId: 's-1', internal: true, messages: msg }).request;
        expect(audit.memory).toEqual({ sessionId: 's-1', topK: expect.any(Number), store: false });
        expect(audit.internal).toBe(true);
        expect(BeesionLegacy.toCompletion(cfg, undefined, { messages: msg }).request).not.toHaveProperty('session');
    });

    test('TTS: the provider voice is the default when the client sends none', () => {
        const c = BeesionLegacy.normalize({ ...CFG, providers: { ...CFG.providers, openai: { ...CFG.providers.openai, voice: 'nova' } } });
        expect(BeesionLegacy.toSpeech(c, 'openai', { text: 'hola' }).request.voice).toBe('nova');
        expect(BeesionLegacy.toSpeech(c, 'openai', { text: 'hola', voice: 'alloy' }).request.voice).toBe('alloy');
    });

    test('the HTTP adapter picks up a new block (runtime config section beesionLegacy) without a restart', () => {
        const self = { _ai: { beesionLegacy: CFG } };
        const get = AiGatewayHttpAdapter.prototype._legacyConfig;
        expect(get.call(self).providers.openai.tts).toBe('tts-1');
        self._ai.beesionLegacy = { ...CFG, providers: { ...CFG.providers, openai: { ...CFG.providers.openai, tts: 'gpt-4o-mini-tts', voice: 'nova' } } };
        expect(get.call(self).providers.openai).toMatchObject({ tts: 'gpt-4o-mini-tts', voice: 'nova' });
        self._ai.beesionLegacy = { enabled: false };
        expect(get.call(self)).toBeNull();
    });

    test('results and errors in the legacy shape', () => {
        expect(BeesionLegacy.toResult({ message: 'hola' }, 'c1')).toEqual({ response: 'hola', messageId: null, requestLogId: null, correlationId: 'c1' });
        expect(BeesionLegacy.toResult({ message: null, toolCalls: [{ id: 't', name: 'f', input: { a: 1 } }] }).response)
            .toEqual({ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, finish_reason: 'tool_calls' });
        expect(BeesionLegacy.error(Object.assign(new Error('quota'), { httpStatus: 429, code: 'QUOTA_EXCEEDED', headers: { 'Retry-After': '30' } })))
            .toEqual({ status: 429, body: { code: 'QUOTA_EXCEEDED', message: 'quota', details: { retryAfterSeconds: 30 } }, headers: { 'Retry-After': '30' } });
        expect(() => BeesionLegacy.provider(cfg, 'mistral')).toThrow(/not registered/);
        expect(() => BeesionLegacy.normalize({ enabled: true })).toThrow(/providers/);
        expect(BeesionLegacy.normalize({ enabled: false })).toBeNull();
    });
});

describe('legacy routes', () => {
    let adapter, base, ai, logSpy;
    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        ai = {
            beesionLegacy: CFG,
            llmResolveModel: jest.fn(async (m) => { const t = MODELS[m]; if (!t) throw Object.assign(new Error('nf'), { httpStatus: 404 }); return { id: m, providerModel: t.providerModel ?? m, ...t }; }),
            llmCall: jest.fn(async (req) => (req.audio ? { message: 'transcrito' } : { message: `ok ${req.llm.id}/${req.llm.model}`, toolCalls: [] })),
            llmStream: jest.fn(),
            llmSpeak: jest.fn(async () => ({ buffer: Buffer.from('ID3'), contentType: 'audio/mpeg' })),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); jest.restoreAllMocks(); });

    const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    test('/completions and /v1/chat/completions?providerId=, with deprecation headers', async () => {
        let res = await post('/completions', { messages: [{ role: 'user', content: 'hola' }] });
        expect(res.status).toBe(200);
        expect(res.headers.get('deprecation')).toBe('true');
        expect(res.headers.get('sunset')).toBe(new Date('2027-06-30').toUTCString());
        expect((await res.json()).response).toBe('ok OpenAI/gpt-4o');
        res = await post('/v1/chat/completions?providerId=azure', { messages: [{ role: 'user', content: 'hola' }] });
        expect((await res.json()).response).toBe('ok AzureOpenAI/gpt-4o');
        expect(ai.llmCall.mock.calls.at(-1)[2].route).toBe('beesion.completions');
    });

    test('an OpenAI request on /v1/chat/completions is untouched by the legacy path', async () => {
        ai.llmCall.mockClear();
        const res = await post('/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'hola' }] });
        const body = await res.json();
        expect(body.object).toBe('chat.completion');
        expect(res.headers.get('deprecation')).toBeNull();
    });

    test('errors keep the legacy shape', async () => {
        const res = await post('/completions?providerId=mistral', { messages: [{ role: 'user', content: 'x' }] });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ code: 'AI_PROVIDER_NOT_FOUND', message: "AI provider 'mistral' is not registered" });
    });

    test('validation errors: 400 VALIDATION_ERROR in the legacy shape, provider never called', async () => {
        ai.llmCall.mockClear();
        for (const body of [{}, { messages: [] }, { messages: [{ role: 'robot', content: 'x' }] }, { messages: [{ role: 'user', content: 'x' }], tools: [{ inputSchema: {} }] }]) {
            const res = await post('/completions', body);
            expect(res.status).toBe(400);
            const json = await res.json();
            expect(json).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
            expect(json).not.toHaveProperty('error');
        }
        expect((await post('/text/speech', { text: '  ' })).status).toBe(400);
        expect(ai.llmCall).not.toHaveBeenCalled();
    });

    test('/text/speech without voice: the provider voice, inline Content-Disposition (#14, #36)', async () => {
        ai.llmSpeak.mockClear();
        ai.beesionLegacy = { ...CFG, providers: { ...CFG.providers, openai: { ...CFG.providers.openai, voice: 'nova' } } };
        try {
            const res = await post('/text/speech', { text: 'hola' });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-disposition')).toBe('inline; filename="speech.mp3"');
            expect(ai.llmSpeak.mock.calls[0][0].voice).toBe('nova');
        } finally {
            ai.beesionLegacy = CFG;
        }
    });

    test('/text/speech and /audio/transcription', async () => {
        let res = await post('/text/speech', { text: 'hola', voice: 'nova' });
        expect(res.headers.get('content-type')).toBe('audio/mpeg');
        expect(ai.llmSpeak.mock.calls[0][0]).toEqual({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'hola', voice: 'nova' });
        const form = new FormData();
        form.append('file', new Blob([Buffer.from('RIFFxxxx')], { type: 'audio/wav' }), 'a.wav');
        res = await fetch(`${base}/audio/transcription`, { method: 'POST', body: form });
        expect(await res.json()).toEqual({ text: 'transcrito' });
        expect(ai.llmCall.mock.calls.at(-1)[0].llm).toEqual({ id: 'OpenAiAudio', model: 'whisper-1' });
    });

    test('disabled → 404 LEGACY_API_DISABLED, and /v1 ignores providerId', async () => {
        adapter._legacyCfg = null;
        const res = await post('/completions', { messages: [{ role: 'user', content: 'x' }] });
        expect(res.status).toBe(404);
        expect((await res.json()).code).toBe('LEGACY_API_DISABLED');
        adapter._legacyCfg = undefined;
    });
});
