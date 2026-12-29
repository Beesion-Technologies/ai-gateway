// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// what can be checked without a real call —
// session limits, draining on a deploy, the cost of each turn as /usage/sessions shows it, and
// ElevenLabs' reported cost of the conversations of a session.
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const RealtimeService = require('./RealtimeService');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const CostStage = require('../finops/CostStage');
const PriceCatalog = require('../finops/PriceCatalog');
const UsageStage = require('../usage/UsageStage');
const UsageService = require('../usage/UsageService');
const AiGateway = require('../../facade/AiGateway');
const OpenAIAdapter = require('../../../infraestructure/output/llm/OpenAIAdapter');
const ElevenLabsAdapter = require('../../../infraestructure/output/llm/ElevenLabsAdapter');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');
const { startFakeElevenLabs, until } = require('../../../infraestructure/output/llm/realtime/elevenlabs/testSupport/fakeElevenLabs');

const MODEL = { id: 'gpt-realtime', adapterId: 'OpenAI', providerModel: 'gpt-realtime', type: 'realtime' };
const md = (username) => ({ origin: { username } });

/** RealtimeService over a pipeline whose sessions are plain emitters (no provider). */
function service({ config = {}, tenantOf = null, openRealtime = null } = {}) {
    const sessions = [];
    const pipeline = {
        openRealtime: openRealtime ?? (async () => {
            const session = Object.assign(new EventEmitter(), { send: jest.fn(), close: jest.fn() });
            sessions.push(session);
            return { session, turn: async () => ({}) };
        }),
    };
    const svc = new RealtimeService({ pipeline, resolveModel: async () => MODEL, config, tenantOf });
    const start = (username, extra = {}) => {
        const closes = [];
        return svc.start({ model: 'gpt-realtime', ...extra }, md(username), { onEvent: () => {}, onClose: (c) => closes.push(c.reason) }).then(h => Object.assign(h, { closes }));
    };
    return { svc, start, sessions };
}

describe('Límites de sesiones', () => {
    test('Límites de sesiones: maxSessionsPerTenant counts every user of the Tenant; another Tenant is not affected; a closed call frees its place', async () => {
        const tenants = { ana: 't1', bob: 't1', eve: 't2' };
        const { svc, start } = service({ config: { maxSessionsPerTenant: 1 }, tenantOf: async (u) => tenants[u] });
        const a = await start('ana');
        await expect(start('bob')).rejects.toMatchObject({ httpStatus: 429, code: 'REALTIME_SESSION_LIMIT' });
        await expect(start('eve')).resolves.toMatchObject({ provider: 'OpenAI' });
        expect(svc.activeSessions).toBe(2);
        a.close('client');
        await expect(start('bob')).resolves.toMatchObject({ provider: 'OpenAI' });
    });

    test('Límites de sesiones: a Tenant lookup that fails counts the call per user, never refuses it', async () => {
        const { start } = service({ config: { maxSessionsPerTenant: 1 }, tenantOf: async () => { throw new Error('mongo down'); } });
        await start('ana');
        await expect(start('bob')).resolves.toBeDefined();
        await expect(start('ana')).rejects.toMatchObject({ code: 'REALTIME_SESSION_LIMIT' });
    });

    test('Límites de sesiones: maxSessions of the replica → 503 REALTIME_CAPACITY; calls still opening count, a failed opening frees its place', async () => {
        let release;
        const gate = new Promise(r => { release = r; });
        let fail = false;
        const { svc, start } = service({
            config: { maxSessions: 2 },
            openRealtime: async () => {
                if (fail) throw Object.assign(new Error('provider down'), { httpStatus: 502 });
                await gate;
                return { session: Object.assign(new EventEmitter(), { send() {}, close() {} }), turn: async () => ({}) };
            },
        });
        const opening = [start('a'), start('b')]; // both still opening
        await new Promise(r => setImmediate(r));
        await expect(start('c')).rejects.toMatchObject({ httpStatus: 503, code: 'REALTIME_CAPACITY' });
        release();
        const [h1] = await Promise.all(opening);
        h1.close('client');
        fail = true;
        await expect(start('d')).rejects.toMatchObject({ httpStatus: 502 });
        expect(svc.activeSessions).toBe(1); // the failed opening left no reservation behind
    });
});

describe('Deploy con llamada en curso (RealtimeService.drain)', () => {
    test('Deploy con llamada en curso: new calls are refused, open ones are told and may end before the timeout', async () => {
        const { svc, start } = service();
        const call = await start('ana');
        const notified = [];
        const drained = svc.drain({ timeoutMs: 5000, notify: (h) => notified.push(h.sessionId) });
        expect(svc.draining).toBe(true);
        expect(notified).toEqual([call.sessionId]);
        await expect(start('bob')).rejects.toMatchObject({ httpStatus: 503, code: 'REALTIME_DRAINING' });
        const t0 = Date.now();
        setTimeout(() => call.close('client'), 50); // the caller hangs up
        await expect(drained).resolves.toBe(0);
        expect(Date.now() - t0).toBeLessThan(1000); // did not wait for the timeout
        expect(call.closes).toEqual(['client']);
    });

    test('Deploy con llamada en curso: a call still open at the timeout is closed as shutdown (provider socket closed too)', async () => {
        const { svc, start, sessions } = service();
        const call = await start('ana');
        await expect(svc.drain({ timeoutMs: 50 })).resolves.toBe(0);
        expect(call.closes).toEqual(['shutdown']);
        expect(sessions[0].close).toHaveBeenCalled();
        expect(svc.activeSessions).toBe(0);
    });
});

describe('Costo por turno (OpenAI Realtime → usage records → /usage/sessions/{id})', () => {
    let provider, upstream, logSpies;
    beforeAll(async () => {
        logSpies = ['log', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        provider = new WebSocketServer({ port: 0, host: '127.0.0.1' });
        provider.on('connection', (ws) => { upstream = ws; ws.on('message', () => {}); });
        await new Promise(r => provider.on('listening', r));
        process.env.BLZ_AI_OPENAI_REALTIME_URL = `ws://127.0.0.1:${provider.address().port}`;
    });
    afterAll(async () => {
        delete process.env.BLZ_AI_OPENAI_REALTIME_URL;
        await new Promise(r => provider.close(r));
        logSpies.forEach(s => s.mockRestore());
    });

    test('Costo por turno: each response is a realtime.turn record with audio, cached and image tokens at the card prices; the session is PRICED', async () => {
        const llmProvider = new LlmProvider();
        llmProvider.register(new OpenAIAdapter());
        const repository = new MemoryUsageRepository();
        const usage = new UsageService({ repository, flushMs: 0 });
        const pipeline = new LlmCallPipeline({
            llmProvider,
            apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'sk-test', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'sk-test' },
            stages: [new CostStage(await new PriceCatalog({ llmProvider }).init()), new UsageStage(usage)],
        });
        const svc = new RealtimeService({ pipeline, resolveModel: async (m) => llmProvider.resolveModel(m) });
        const handle = await svc.start({ sessionId: 'call-77', model: 'gpt-realtime', audioFormat: 'g711_ulaw' }, md('ivr'), { onEvent: () => {}, onClose: () => {} });

        const turn = (id, u) => upstream.send(JSON.stringify({ type: 'response.done', response: { id, status: 'completed', output: [], usage: u } }));
        // text 100 (50 cached), audio 1000 (200 cached), image 200 (50 cached); out: text 20, audio 500
        turn('r1', { input_tokens: 1300, output_tokens: 520, input_token_details: { text_tokens: 100, audio_tokens: 1000, image_tokens: 200, cached_tokens: 300, cached_tokens_details: { text_tokens: 50, audio_tokens: 200, image_tokens: 50 } }, output_token_details: { text_tokens: 20, audio_tokens: 500 } });
        turn('r2', { input_tokens: 10, output_tokens: 100, input_token_details: { text_tokens: 10, audio_tokens: 0, cached_tokens: 0 }, output_token_details: { text_tokens: 0, audio_tokens: 100 } });
        await new Promise(r => setTimeout(r, 100)); // let both turns run
        handle.close('client');
        await usage.flush();

        const records = (await repository.query({ sessionId: 'call-77' })).records;
        const turns = records.filter(r => r.route === 'realtime.turn');
        expect(turns).toHaveLength(2);
        // card gpt-realtime (USD/1M = micro-USD/token): input 4, output 16, cacheRead 0.4, audioInput 32, audioOutput 64, audioCacheRead 0.4, imageInput 5
        const first = turns.find(r => r.audioInputTokens === 800);
        expect(first).toMatchObject({ sessionId: 'call-77', model: 'gpt-realtime', inputTokens: 50, cacheReadTokens: 100, audioInputTokens: 800, imageInputTokens: 150, outputTokens: 20, audioOutputTokens: 500 });
        expect(first.costMicroUsd).toBe(50 * 4 + 100 * 0.4 + 800 * 32 + 200 * 0.4 + 150 * 5 + 20 * 16 + 500 * 64);
        expect(turns.find(r => r !== first).costMicroUsd).toBe(10 * 4 + 100 * 64);

        const cost = await usage.sessionCost('call-77', md('ivr'));
        expect(cost.status).toBe('PRICED');
        expect(cost.totals).toMatchObject({ audioInputTokens: 800, audioOutputTokens: 600 });
        expect(cost.costMicroUsd).toBe(records.reduce((s, r) => s + (r.costMicroUsd ?? 0), 0));
        expect(cost.breakdown.map(b => b.route)).toContain('realtime.turn');
    });
});

describe('ElevenLabs: costo de la sesión (providerSessionId + providerReported)', () => {
    let fake, logSpies;
    beforeAll(async () => {
        logSpies = ['log', 'info', 'warn', 'error', 'debug'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        fake = await startFakeElevenLabs();
    });
    afterAll(async () => { await fake.close(); logSpies.forEach(s => s.mockRestore()); });

    /** One ElevenLabs call of a bit more than a second through the real pipeline (cost + usage stages). */
    async function elevenLabsCall(sessionId) {
        const llmProvider = new LlmProvider();
        llmProvider.register(new ElevenLabsAdapter({ agents: { ASTERISK: 'agent_asterisk' }, price: { audioPerMinute: 0.1 }, wsUrl: fake.wsUrl, apiUrl: 'http://127.0.0.1:9', usageIntervalMs: 60000 }));
        const repository = new MemoryUsageRepository();
        const usage = new UsageService({ repository, flushMs: 0 });
        const pipeline = new LlmCallPipeline({
            llmProvider,
            apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'xi-key', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'xi-key' },
            stages: [new CostStage(await new PriceCatalog({ llmProvider }).init()), new UsageStage(usage)],
        });
        const svc = new RealtimeService({ pipeline, resolveModel: async (m) => llmProvider.resolveModel(m) });
        fake.received.length = 0;
        const handle = await svc.start({ sessionId, provider: 'elevenlabs', audioFormat: 'g711_ulaw' }, md('ivr'), { onEvent: () => {}, onClose: () => {} });
        await until(() => fake.ofType('conversation_initiation_client_data').length === 1, 'initiation');
        fake.send({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'conv_123', user_input_audio_format: 'ulaw_8000', agent_output_audio_format: 'ulaw_8000' } });
        await new Promise(r => setTimeout(r, 1100)); // > 1 s of conversation
        handle.close('client');
        await new Promise(r => setTimeout(r, 100)); // the final usage of the call
        await usage.flush();
        const turns = (await repository.query({ sessionId, route: 'realtime.turn' })).records;
        return { usage, turns };
    }

    test('ElevenLabs: costo: the minutes of the call are recorded with the ElevenLabs conversation id, and ?provider=true asks ElevenLabs once per conversation', async () => {
        const { usage, turns } = await elevenLabsCall('call-el');
        expect(turns.length).toBeGreaterThan(0);
        expect(turns.every(r => r.providerSessionId === 'conv_123' && r.audioSeconds > 1)).toBe(true);

        // GET /usage/sessions/{id}?provider=true
        const gw = Object.create(AiGateway.prototype);
        gw._usageService = usage;
        const providerSessionCost = jest.fn(async () => ({ status: 'REPORTED', costUsd: 0.12, breakdown: { llm: 0.02 } }));
        gw._orchestrator = { llmCallPipeline: { providerSessionCost } };
        const cost = await gw.usageSessionCost('call-el', md('ivr'), { provider: true });
        expect(providerSessionCost).toHaveBeenCalledTimes(1); // several records of one conversation: asked once
        expect(providerSessionCost).toHaveBeenCalledWith({ adapterId: 'ElevenLabs', username: 'ivr', providerSessionId: 'conv_123' });
        expect(cost.providerReported).toEqual([{ adapterId: 'ElevenLabs', providerSessionId: 'conv_123', status: 'REPORTED', costUsd: 0.12, breakdown: { llm: 0.02 } }]);

        // ElevenLabs unreachable: ERROR for that conversation, the gateway's estimate still answered
        providerSessionCost.mockRejectedValueOnce(new Error('ElevenLabs 503'));
        const down = await gw.usageSessionCost('call-el', md('ivr'), { provider: true });
        expect(down.costMicroUsd).toBe(cost.costMicroUsd);
        expect(down.providerReported).toEqual([expect.objectContaining({ status: 'ERROR', costUsd: null, detail: 'ElevenLabs 503' })]);

        // without ?provider=true, or for an unknown session, ElevenLabs is not asked
        providerSessionCost.mockClear();
        expect(await gw.usageSessionCost('call-el', md('ivr'))).not.toHaveProperty('providerReported');
        expect((await gw.usageSessionCost('nope', md('ivr'), { provider: true })).status).toBe('NO_USAGE');
        expect(providerSessionCost).not.toHaveBeenCalled();
    });

    test('session.update a mitad de llamada (ElevenLabs): refused with an error the client sees; the call goes on', async () => {
        const llmProvider = new LlmProvider();
        llmProvider.register(new ElevenLabsAdapter({ agents: { ASTERISK: 'agent_asterisk' }, wsUrl: fake.wsUrl, apiUrl: 'http://127.0.0.1:9' }));
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'xi-key', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'xi-key' } });
        const svc = new RealtimeService({ pipeline, resolveModel: async (m) => llmProvider.resolveModel(m) });
        fake.received.length = 0;
        const handle = await svc.start({ sessionId: 'call-el-upd', provider: 'elevenlabs', audioFormat: 'g711_ulaw' }, md('ivr'), { onEvent: () => {}, onClose: () => {} });
        await until(() => fake.ofType('conversation_initiation_client_data').length === 1, 'initiation');
        await expect(Promise.resolve().then(() => handle.send({ type: 'session.update', instructions: 'Pausa' }))).rejects.toThrow(/not supported with ElevenLabs/);
        expect(svc.activeSessions).toBe(1);
        handle.send({ type: 'audio.input', audio: Buffer.from([1, 2]).toString('base64') }); // still usable
        handle.close('client');
    });

    test('ElevenLabs: palabras clave de ASR: at most 50, unique ignoring case, trimmed, only text', () => {
        const { sanitizeAsrKeywords } = require('../../../infraestructure/output/llm/realtime/elevenlabs/ElevenLabsRealtimeSession');
        const many = Array.from({ length: 70 }, (_, i) => `name${i}`);
        expect(sanitizeAsrKeywords(many)).toHaveLength(50);
        expect(sanitizeAsrKeywords(['  José  ', 'JOSÉ', 'josé', null, { a: 1 }, '   ', 'Pérez-Núñez'])).toEqual(['José', 'Pérez-Núñez']);
        expect(sanitizeAsrKeywords('José')).toEqual([]);
        expect(sanitizeAsrKeywords(undefined)).toEqual([]);
    });

    // Regression: a card model declared as "{adapterId}/{model}" is priced when the call names it
    // without the prefix (PriceCatalog._catalogId) — it used to come out unpriced (costMicroUsd null).
    test('ElevenLabs: costo: the minutes are priced at price.audioPerMinute and the session is PRICED', async () => {
        const { usage, turns } = await elevenLabsCall('call-el-priced');
        const seconds = turns.reduce((s, r) => s + r.audioSeconds, 0);
        expect(turns.every(r => Number.isSafeInteger(r.costNanoUsd))).toBe(true);
        expect(turns.reduce((s, r) => s + r.costNanoUsd, 0)).toBeCloseTo((seconds / 60) * 0.1 * 1e9, -4);
        expect((await usage.sessionCost('call-el-priced', md('ivr'))).status).toBe('PRICED');
    });
});
