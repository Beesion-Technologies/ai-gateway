// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// at the wire: what each official SDK sees when a reply is cut
// (max_tokens), filtered by the provider, or rejected by the gateway, on /v1/chat/completions,
// /v1/messages and /v1/responses — with and without streaming — plus /v1/embeddings.
const OpenAI = require('openai');
const Anthropic = require('@anthropic-ai/sdk');
const AiGatewayHttpAdapter = require('./AiGatewayHttpAdapter');
const GatewayError = require('../../../application/helper/GatewayError');

const KEY = 'gw-key';
const auth = {
    authenticate: async (h) => (h.authorization === `Bearer ${KEY}` || h['x-api-key'] === KEY
        ? { valid: true, principal: { sub: 'ana', roles: [] } } : { valid: false, reason: 'Unauthorized' }),
};
const MODELS = {
    'gpt-4o': { id: 'gpt-4o', adapterId: 'OpenAI', providerModel: 'gpt-4o', type: 'chat' },
    'text-embedding-3-small': { id: 'text-embedding-3-small', adapterId: 'OpenAI', providerModel: 'text-embedding-3-small', type: 'embedding' },
};
const USAGE = { inputTokens: 5, outputTokens: 3 };

describe('compatible APIs with the official SDKs', () => {
    let adapter, base, ai, logSpy;
    let next; // { message, stopReason } the gateway answers with, or an error to throw

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const reply = () => { if (next instanceof Error) throw next; return { message: next.message, toolCalls: [], stopReason: next.stopReason, usage: USAGE }; };
        ai = {
            llmResolveModel: jest.fn(async (m) => {
                if (!MODELS[m]) throw Object.assign(new Error(`The model "${m}" does not exist`), { httpStatus: 404, code: 'model_not_found', param: 'model' });
                return MODELS[m];
            }),
            llmListAllModels: jest.fn(async () => Object.values(MODELS)),
            llmCall: jest.fn(async () => reply()),
            llmStream: jest.fn(async () => {
                const r = reply();
                return (async function* () {
                    yield { type: 'text', text: r.message.slice(0, 3) };
                    yield { type: 'text', text: r.message.slice(3) };
                    yield { type: 'done', response: r };
                })();
            }),
            llmEmbed: jest.fn(async (req) => ({ data: req.input.map((_, i) => ({ index: i, embedding: [0.5 + i, -0.25, 1e-3] })), usage: { inputTokens: 7 } })),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); jest.restoreAllMocks(); logSpy.mockRestore(); });
    beforeEach(() => { jest.clearAllMocks(); next = { message: 'Hola mundo', stopReason: 'end_turn' }; });

    const openai = () => new OpenAI({ apiKey: KEY, baseURL: `${base}/v1`, maxRetries: 0 });
    const anthropic = () => new Anthropic({ apiKey: KEY, baseURL: base, maxRetries: 0 });
    const chat = (extra = {}) => ({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hola' }], max_tokens: 5, ...extra });

    describe('Respuesta cortada (maxTokens bajo en las tres APIs)', () => {
        beforeEach(() => { next = { message: 'Hola mun', stopReason: 'max_tokens' }; });

        test('Respuesta cortada: /v1/chat/completions → finish_reason length (stream or not); max_tokens reaches the gateway', async () => {
            const c = await openai().chat.completions.create(chat());
            expect(c.choices[0]).toMatchObject({ finish_reason: 'length', message: { content: 'Hola mun' } });
            expect(ai.llmCall.mock.calls[0][0].llm.maxTokens).toBe(5);
            const stream = await openai().chat.completions.create(chat({ stream: true }));
            const reasons = [];
            let text = '';
            for await (const chunk of stream) {
                for (const ch of chunk.choices) { text += ch.delta?.content ?? ''; if (ch.finish_reason) reasons.push(ch.finish_reason); }
            }
            expect(text).toBe('Hola mun');
            expect(reasons).toEqual(['length']);
        });

        test('Respuesta cortada: /v1/messages → stop_reason max_tokens (stream or not)', async () => {
            const m = await anthropic().messages.create(chat({ max_tokens: 5 }));
            expect(m).toMatchObject({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Hola mun' }] });
            const final = await anthropic().messages.stream(chat({ max_tokens: 5 })).finalMessage();
            expect(final.stop_reason).toBe('max_tokens');
            expect(final.content[0].text).toBe('Hola mun');
        });

        test('Respuesta cortada: /v1/responses → status incomplete, reason max_output_tokens (stream or not)', async () => {
            const r = await openai().responses.create({ model: 'gpt-4o', input: 'hola', max_output_tokens: 16 });
            expect(r).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
            expect(r.output_text).toBe('Hola mun');
            const events = [];
            const stream = openai().responses.stream({ model: 'gpt-4o', input: 'hola', max_output_tokens: 16 });
            for await (const e of stream) events.push(e.type);
            expect(events).toContain('response.incomplete');
            expect(events).not.toContain('response.completed');
            expect((await stream.finalResponse()).status).toBe('incomplete');
        });
    });

    describe('Filtro de contenido', () => {
        beforeEach(() => { next = { message: '', stopReason: 'content_filter' }; });

        test('Filtro de contenido: content_filter / refusal / incomplete content_filter', async () => {
            expect((await openai().chat.completions.create(chat())).choices[0].finish_reason).toBe('content_filter');
            expect((await anthropic().messages.create(chat())).stop_reason).toBe('refusal');
            expect(await openai().responses.create({ model: 'gpt-4o', input: 'hola' }))
                .toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } });
        });
    });

    test('Salida estructurada cortada: 502 STRUCTURED_OUTPUT_TRUNCATED reaches every SDK as a server error with the code', async () => {
        next = new GatewayError(502, 'STRUCTURED_OUTPUT_TRUNCATED', 'the structured output was cut at max_tokens; raise max_tokens');
        const rf = { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object', properties: { a: { type: 'string' } } } } };
        await expect(openai().chat.completions.create(chat({ response_format: rf }))).rejects.toMatchObject({ status: 502, code: 'STRUCTURED_OUTPUT_TRUNCATED' });
        await expect(openai().chat.completions.create(chat({ response_format: rf, stream: true }))).rejects.toMatchObject({ status: 502 });
        const err = await anthropic().messages.create(chat()).catch(e => e);
        expect(err.status).toBe(502);
        expect(JSON.stringify(err.error)).toContain('STRUCTURED_OUTPUT_TRUNCATED');
        await expect(openai().responses.create({ model: 'gpt-4o', input: 'x', text: { format: { type: 'json_schema', name: 'r', schema: rf.json_schema.schema } } }))
            .rejects.toMatchObject({ status: 502 });
    });

    test('Capacidades: MODEL_CAPABILITY_UNSUPPORTED → 400 BadRequestError with the code, stream or not', async () => {
        next = new GatewayError(400, 'MODEL_CAPABILITY_UNSUPPORTED', 'model "gpt-4o" does not support vision');
        const img = { model: 'gpt-4o', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/a.png' } }] }] };
        await expect(openai().chat.completions.create(img)).rejects.toMatchObject({ status: 400, code: 'MODEL_CAPABILITY_UNSUPPORTED' });
        await expect(openai().chat.completions.create({ ...img, stream: true })).rejects.toMatchObject({ status: 400, code: 'MODEL_CAPABILITY_UNSUPPORTED' });
    });

    describe('/v1/embeddings', () => {
        test('/v1/embeddings: the SDK (base64 by default) gets the same floats, ordered; usage', async () => {
            const res = await openai().embeddings.create({ model: 'text-embedding-3-small', input: ['uno', 'dos'] });
            expect(res.data.map(d => d.index)).toEqual([0, 1]);
            expect(res.data[0].embedding).toEqual([0.5, -0.25, expect.closeTo(1e-3, 6)]);
            expect(res.data[1].embedding[0]).toBe(1.5);
            expect(res.usage).toMatchObject({ prompt_tokens: 7, total_tokens: 7 });
            expect(ai.llmEmbed.mock.calls[0][0]).toMatchObject({ llm: { id: 'OpenAI', model: 'text-embedding-3-small' }, input: ['uno', 'dos'] });
            const floats = await openai().embeddings.create({ model: 'text-embedding-3-small', input: 'tres', encoding_format: 'float' });
            expect(floats.data[0].embedding).toEqual([0.5, -0.25, 0.001]);
        });

        test('Tipo de modelo equivocado: a chat model on /v1/embeddings and an embedding model on chat → 404 naming the right route', async () => {
            await expect(openai().embeddings.create({ model: 'gpt-4o', input: 'x' })).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
            await expect(openai().chat.completions.create({ model: 'text-embedding-3-small', messages: [{ role: 'user', content: 'x' }] }))
                .rejects.toMatchObject({ status: 404, message: expect.stringContaining('/v1/embeddings') });
            await expect(anthropic().messages.create({ model: 'text-embedding-3-small', max_tokens: 5, messages: [{ role: 'user', content: 'x' }] }))
                .rejects.toMatchObject({ status: 404 });
            expect(ai.llmEmbed).not.toHaveBeenCalled();
            expect(ai.llmCall).not.toHaveBeenCalled();
        });
    });
});
