// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// what the unit level can check of each row,
// end to end through LlmCallPipeline + CostStage + AdmissionStage (caller identity) + UsageStage,
// on the in-memory usage repository. Rows already covered elsewhere are not repeated here.
const UsageService = require('./UsageService');
const UsageStage = require('./UsageStage');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const PriceCatalog = require('../finops/PriceCatalog');
const CostStage = require('../finops/CostStage');
const AdmissionStage = require('../finops/AdmissionStage');
const CallerDirectory = require('../../helper/CallerDirectory');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

const ADMIN = { origin: { username: 'boss', roles: ['admin'] } };
const ANA = { origin: { username: 'ana', roles: [], credentialId: 'ak_ana_1' } };

// A normalized adapter answer (LlmProvider validates the shape).
const answer = (message, usage) => ({ message, toolCalls: [], stopReason: 'end_turn', latency: 1, usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, ...usage, total: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) } });

function provider() {
    const p = new LlmProvider();
    p.register({
        id: 'OpenAI',
        card: { models: [
            { id: 'gpt-4o', default: true, price: { input: 2.5, output: 10, cacheRead: 1.25 } },
            { id: 'o4-mini', price: { input: 1.1, output: 4.4, cacheRead: 0.275 } },
            { id: 'gpt-new' }, // no price yet
        ] },
        send: jest.fn(async (_k, req) => {
            if (req.llm.model === 'o4-mini') return answer('ok', { inputTokens: 200, cacheReadTokens: 800, outputTokens: 300, reasoningTokens: 250 });
            return answer('ok', { inputTokens: 100, outputTokens: 50 });
        }),
    });
    p.register({
        id: 'OpenAiAudio',
        card: { models: [
            { id: 'whisper-1', type: 'audio', price: { audioPerMinute: 0.006 } },
            { id: 'gpt-4o-transcribe', type: 'audio', price: { input: 2.5, output: 10, audioInput: 6 } },
            { id: 'tts-1', type: 'speech', price: { perMillionCharacters: 15 } },
        ] },
        send: jest.fn(async (_k, req) => (req.llm.model === 'whisper-1'
            ? answer('hola', { audioDurationSeconds: 90 })
            : answer('hola', { inputTokens: 20, audioInputTokens: 1000, outputTokens: 5 }))),
        speak: jest.fn(async (_k, { input }) => ({ buffer: Buffer.from('ID3'), contentType: 'audio/mpeg', usage: { characters: input.length } })),
    });
    return p;
}

async function setup({ captureContent = false } = {}) {
    const llmProvider = provider();
    const repository = new MemoryUsageRepository();
    const accountService = { getByUsername: jest.fn(async (u) => (u === 'ana' ? { id: 'acc-ops', tenantId: 'acme' } : null)) };
    const usage = new UsageService({ repository, flushMs: 0, adminRoles: ['admin'], accountService, captureContent });
    const priceCatalog = await new PriceCatalog({ llmProvider }).init();
    const pipeline = new LlmCallPipeline({
        llmProvider,
        apiKeyRepository: { getApiKey: jest.fn(async () => 'k') },
        stages: [
            new CostStage(priceCatalog),
            new AdmissionStage({ limitService: null, callerDirectory: new CallerDirectory({ accountService }), priceCatalog, llmProvider }),
            new UsageStage(usage),
        ],
    });
    const records = async () => { await usage.flush(); return (await repository.query({})).records; };
    return { pipeline, usage, records, llmProvider };
}

const chat = (model, content = 'hola') => ({ llm: { id: 'OpenAI', model }, messages: [{ role: 'user', content }] });
const audio = (model) => ({ llm: { id: 'OpenAiAudio', model }, messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.ogg', file_data: 'data:audio/ogg;base64,T2dnUw==' } }] }] });

describe('Uso, costos y sesiones', () => {
    test('Un registro por llamada: chat, STT (por minuto y por tokens) y TTS, con tenant, cuenta, credencial, modelo, tokens, costo y duración', async () => {
        const { pipeline, records } = await setup();
        await pipeline.execute(chat('gpt-4o'), ANA);
        await pipeline.execute(audio('whisper-1'), ANA, { route: 'openai.audio.transcriptions' });
        await pipeline.execute(audio('gpt-4o-transcribe'), ANA, { route: 'openai.audio.transcriptions' });
        await pipeline.speak({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'x'.repeat(1000), voice: 'nova' }, ANA);

        const rows = await records();
        expect(rows).toHaveLength(4);
        for (const r of rows) {
            expect(r).toMatchObject({ username: 'ana', credentialId: 'ak_ana_1', accountId: 'acc-ops', tenantId: 'acme', status: 'ok', httpStatus: 200 });
            expect(r.durationMs).toEqual(expect.any(Number));
            expect(r.priceVersion).toEqual(expect.any(String));
        }
        const by = Object.fromEntries(rows.map(r => [r.model, r]));
        expect(by['gpt-4o']).toMatchObject({ route: 'llm.call', inputTokens: 100, outputTokens: 50, costMicroUsd: 100 * 2.5 + 50 * 10 });
        expect(by['whisper-1']).toMatchObject({ route: 'openai.audio.transcriptions', audioSeconds: 90, costMicroUsd: 9000 }); // 1.5 min × $0.006
        expect(by['gpt-4o-transcribe']).toMatchObject({ audioInputTokens: 1000, costMicroUsd: 20 * 2.5 + 1000 * 6 + 5 * 10 }); // audio tokens at audioInput, not at the text price
        expect(by['tts-1']).toMatchObject({ route: 'openai.audio.speech', characters: 1000, costMicroUsd: 15000 }); // 1000 chars × $15/1M
    });

    test('Llamada fallida: status error, errorCode, httpStatus y errorMessage de una línea; con captureContent, el request protegido', async () => {
        const { pipeline, records, llmProvider } = await setup({ captureContent: true });
        llmProvider.adapters.get('OpenAI').send = jest.fn(async () => {
            throw Object.assign(new Error('upstream exploded\n    at Provider.send (x.js:1)\n    at y'), { httpStatus: 502, code: 'PROVIDER_ERROR' });
        });
        const guard = {
            protect: jest.fn(async (req) => { const p = { ...req, messages: [{ role: 'user', content: 'mail <EMAIL_ADDRESS>' }] }; return { request: p, redactedRequest: p, session: null }; }),
            restore: jest.fn(async (r) => ({ response: r, redactedResponse: r })),
        };
        pipeline._secureDataGuard = guard;
        await expect(pipeline.execute(chat('gpt-4o', 'mail ana@acme.com'), ANA)).rejects.toMatchObject({ httpStatus: 502 });
        await new Promise(r => setImmediate(r));
        const [r] = await records();
        expect(r).toMatchObject({ status: 'error', errorCode: 'PROVIDER_ERROR', httpStatus: 502, costMicroUsd: null });
        expect(r.errorMessage).toBe('upstream exploded at Provider.send (x.js:1) at y');
        expect(r.content.request).toContain('<EMAIL_ADDRESS>');
        expect(JSON.stringify(r)).not.toContain('ana@acme.com');
    });

    test('Resumen: por día, con avgDurationMs, avgTtftMs, firstAt/lastAt y audio', async () => {
        const repository = new MemoryUsageRepository();
        const r = (id, ts, extra) => ({ id, timestamp: ts, username: 'ana', status: 'ok', inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: 10, durationMs: 100, ttftMs: null, ...extra });
        await repository.append([
            r('1', '2026-11-20T09:00:00.000Z', { durationMs: 100, ttftMs: 40, stream: true }),
            r('2', '2026-11-20T18:30:00.000Z', { durationMs: 300 }),
            r('3', '2026-11-21T10:00:00.000Z', { audioSeconds: 90, route: 'openai.audio.transcriptions', durationMs: 500 }),
            r('4', '2026-11-21T11:00:00.000Z', { audioInputTokens: 400, audioOutputTokens: 600, route: 'realtime.turn', status: 'error', errorCode: 'PROVIDER_ERROR', httpStatus: 502 }),
        ]);
        const usage = new UsageService({ repository, flushMs: 0, adminRoles: ['admin'] });
        const { rows } = await usage.summary({ groupBy: 'day' }, ADMIN);
        const byDay = Object.fromEntries(rows.map(x => [x.day, x]));
        expect(byDay['2026-11-20']).toMatchObject({ requests: 2, errors: 0, avgDurationMs: 200, avgTtftMs: 40, firstAt: '2026-11-20T09:00:00.000Z', lastAt: '2026-11-20T18:30:00.000Z', costMicroUsd: 20 });
        expect(byDay['2026-11-21']).toMatchObject({ requests: 2, errors: 1, avgTtftMs: null, audioSeconds: 90, audioInputTokens: 400, audioOutputTokens: 600, firstAt: '2026-11-21T10:00:00.000Z', lastAt: '2026-11-21T11:00:00.000Z' });
    });

    test('Tokens cacheados y de razonamiento: cacheReadTokens aparte del input, reasoningTokens informados, costo con el precio de caché', async () => {
        const { pipeline, records } = await setup();
        await pipeline.execute(chat('o4-mini'), ANA);
        const [r] = await records();
        expect(r).toMatchObject({ inputTokens: 200, cacheReadTokens: 800, outputTokens: 300, reasoningTokens: 250 });
        // reasoning is part of the output (never added twice); cached prompt tokens at cacheRead, not at input
        expect(r.costMicroUsd).toBe(Math.round(200 * 1.1 + 800 * 0.275 + 300 * 4.4));
    });

    test('Modelo sin precio: costMicroUsd null (nunca 0) y unpricedRequests > 0 en el resumen y la sesión', async () => {
        const { pipeline, records, usage } = await setup();
        await pipeline.execute({ ...chat('gpt-new'), session: { sessionId: 'S-1' } }, ANA);
        await pipeline.execute({ ...chat('gpt-4o'), session: { sessionId: 'S-1' } }, ANA);
        const rows = await records();
        expect(rows.find(r => r.model === 'gpt-new')).toMatchObject({ costMicroUsd: null, priceVersion: null, sessionId: 'S-1' });
        const { rows: [total] } = await usage.summary({ groupBy: '' }, ADMIN);
        expect(total).toMatchObject({ requests: 2, unpricedRequests: 1, costMicroUsd: 750 }); // the priced call only: a lower bound
        expect((await usage.sessionCost('S-1', ADMIN)).status).toBe('UNPRICED');
        expect((await usage.summary({ groupBy: 'model' }, ADMIN)).rows.find(x => x.model === 'gpt-new')).toMatchObject({ costMicroUsd: 0, unpricedRequests: 1 });
    });
});
