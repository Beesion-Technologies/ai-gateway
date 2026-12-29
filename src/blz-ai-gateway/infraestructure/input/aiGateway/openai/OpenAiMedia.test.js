// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// /v1/audio/transcriptions and /v1/images/generations: mappers, the endpoint with the
// official `openai` SDK as the client, LlmProvider.generateImage, the pipeline and pricing.
const OpenAI = require('openai');
const { toFile } = require('openai');
const OpenAiAudio = require('./OpenAiAudio');
const OpenAiImages = require('./OpenAiImages');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');
const LlmProvider = require('../../../../application/core/LlmProvider');
const LlmCallPipeline = require('../../../../application/core/llm/LlmCallPipeline');
const LlmRetryPolicy = require('../../../../application/core/resilience/LlmRetryPolicy');
const CostStage = require('../../../../application/core/finops/CostStage');
const PriceCatalog = require('../../../../application/core/finops/PriceCatalog');
const Price = require('../../../../application/core/finops/Price');
const CostCalculator = require('../../../../application/core/finops/CostCalculator');
const TokenEstimate = require('../../../../application/helper/TokenEstimate');

const file = (bytes = 10, type = 'audio/wav') => ({ filename: 'a.wav', headers: { 'content-type': type }, payload: Buffer.alloc(bytes, 7) });

describe('OpenAiAudio mapper', () => {
    test('the audio is a file block, the prompt a text block of the same message (Secure Data sees it)', () => {
        const out = OpenAiAudio.toTranscriptionRequest({ file: file(3), model: 'whisper-1', prompt: 'ana@acme.com', language: 'es', temperature: '0.2' });
        expect(out.responseFormat).toBe('json');
        expect(out.request).toEqual({
            llm: { model: 'whisper-1' },
            messages: [{ role: 'user', content: [
                { type: 'file', file: { filename: 'a.wav', file_data: 'data:audio/wav;base64,BwcH' } },
                { type: 'text', text: 'ana@acme.com' },
            ] }],
            audio: { language: 'es', temperature: 0.2 },
        });
    });

    test('a file without extension or with a generic type gets them from its content (WhatsApp OGG voice notes)', () => {
        const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]);
        expect(OpenAiAudio.audioFile(ogg, 'blob', 'application/octet-stream')).toEqual({ filename: 'blob.ogg', mediaType: 'audio/ogg' });
        expect(OpenAiAudio.audioFile(ogg, undefined, undefined)).toEqual({ filename: 'audio.ogg', mediaType: 'audio/ogg' });
        const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);
        expect(OpenAiAudio.audioFile(wav, 'nota.bin', 'audio/x-wav')).toEqual({ filename: 'nota.wav', mediaType: 'audio/x-wav' });
        expect(OpenAiAudio.audioFile(Buffer.alloc(20), 'x.mp3', 'application/octet-stream')).toEqual({ filename: 'x.mp3', mediaType: 'audio/mpeg' });
        expect(OpenAiAudio.audioFile(Buffer.alloc(20), 'x', '')).toEqual({ filename: 'x.webm', mediaType: 'audio/webm' });
    });

    test.each([
        [{ file: file() }, 'missing_model'],
        [{ model: 'm' }, 'missing_file'],
        [{ model: 'm', file: file(), response_format: 'verbose_json' }, 'unsupported_parameter'],
        [{ model: 'm', file: file(), stream: 'true' }, 'unsupported_parameter'],
        [{ model: 'm', file: file(), temperature: '3' }, 'invalid_value'],
    ])('rejects %j with 400 %s', (payload, code) => {
        expect(() => OpenAiAudio.toTranscriptionRequest(payload)).toThrow(expect.objectContaining({ httpStatus: 400, code }));
    });

    test('response: json with the duration as usage; text as is', () => {
        expect(OpenAiAudio.toResponse({ message: 'hola', usage: { audioDurationSeconds: 89.4 } }, 'json')).toEqual({ text: 'hola', usage: { type: 'duration', seconds: 90 } });
        expect(OpenAiAudio.toResponse({ message: 'hola', usage: {} }, 'json')).toEqual({ text: 'hola' });
        expect(OpenAiAudio.toResponse({ message: 'hola' }, 'text')).toBe('hola');
    });
});

describe('OpenAiImages mapper', () => {
    test('request and response', () => {
        expect(OpenAiImages.toImageRequest({ model: 'dall-e-3', prompt: 'un faro', n: 2, size: '1024x1024', response_format: 'b64_json', user: 'x' }))
            .toEqual({ model: 'dall-e-3', request: { llm: { model: 'dall-e-3' }, prompt: 'un faro', n: 2, size: '1024x1024', responseFormat: 'b64_json' } });
        const out = OpenAiImages.toResponse({ data: [{ b64_json: 'AA', revised_prompt: 'r' }, { url: 'http://x' }], usage: { inputTokens: 0, outputTokens: 0 } });
        expect(out.data).toEqual([{ b64_json: 'AA', revised_prompt: 'r' }, { url: 'http://x' }]);
        expect(out.usage).toBeUndefined();
    });

    test.each([
        [{ prompt: 'x' }, 'missing_model'],
        [{ model: 'm', prompt: ' ' }, 'invalid_prompt'],
        [{ model: 'm', prompt: 'x', n: 11 }, 'invalid_value'],
        [{ model: 'm', prompt: 'x', response_format: 'png' }, 'invalid_value'],
        [{ model: 'm', prompt: 'x', background: 'transparent' }, 'unsupported_parameter'],
    ])('rejects %j with 400 %s', (body, code) => {
        expect(() => OpenAiImages.toImageRequest(body)).toThrow(expect.objectContaining({ httpStatus: 400, code }));
    });
});

describe('/v1/audio/transcriptions and /v1/images/generations with the openai SDK', () => {
    const MODELS = [
        { id: 'whisper-1', adapterId: 'OpenAiAudio', providerModel: 'whisper-1', type: 'audio' },
        { id: 'dall-e-3', adapterId: 'OpenAI', providerModel: 'dall-e-3', type: 'image' },
        { id: 'gpt-4o', adapterId: 'OpenAI', providerModel: 'gpt-4o', type: 'chat' },
    ];
    let adapter, ai, client, logSpy;

    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmResolveModel: jest.fn(async (model) => MODELS.find(m => m.id === model) ?? Promise.reject(Object.assign(new Error('nope'), { httpStatus: 404, code: 'model_not_found' }))),
            llmCall: jest.fn(async () => ({ message: 'hola mundo', toolCalls: [], stopReason: 'end_turn', usage: { audioDurationSeconds: 3 } })),
            llmGenerateImage: jest.fn(async (request) => ({ data: Array.from({ length: request.n ?? 1 }, () => ({ url: 'http://img' })), usage: { inputTokens: 0, outputTokens: 0, images: request.n ?? 1 } })),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        client = new OpenAI({ apiKey: 'k', baseURL: `http://127.0.0.1:${adapter._server.info.port}/v1`, maxRetries: 0 });
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });
    beforeEach(() => jest.clearAllMocks());

    test('transcriptions.create — multipart reaches llmCall as a file block, route openai.audio.transcriptions', async () => {
        const out = await client.audio.transcriptions.create({ model: 'whisper-1', file: await toFile(Buffer.from('RIFF....'), 'n.wav', { type: 'audio/wav' }), language: 'es' });
        expect(out).toEqual({ text: 'hola mundo', usage: { type: 'duration', seconds: 3 } });
        const [request, , options] = ai.llmCall.mock.calls[0];
        expect(request.llm).toEqual({ id: 'OpenAiAudio', model: 'whisper-1' });
        expect(request.messages[0].content[0].file.file_data).toBe(`data:audio/wav;base64,${Buffer.from('RIFF....').toString('base64')}`);
        expect(request.audio).toEqual({ language: 'es' });
        expect(options).toEqual({ route: 'openai.audio.transcriptions' });

        const text = await client.audio.transcriptions.create({ model: 'whisper-1', file: await toFile(Buffer.from('x'), 'n.wav'), response_format: 'text' });
        expect(text).toBe('hola mundo');
    });

    test('images.generate', async () => {
        const out = await client.images.generate({ model: 'dall-e-3', prompt: 'un faro', n: 2 });
        expect(out.data).toEqual([{ url: 'http://img' }, { url: 'http://img' }]);
        expect(ai.llmGenerateImage.mock.calls[0][0]).toMatchObject({ llm: { id: 'OpenAI', model: 'dall-e-3' }, prompt: 'un faro', n: 2 });
    });

    test('each route only serves its model type (and chat rejects the others), 404 model_not_found', async () => {
        await expect(client.audio.transcriptions.create({ model: 'gpt-4o', file: await toFile(Buffer.from('x'), 'n.wav') })).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
        await expect(client.images.generate({ model: 'whisper-1', prompt: 'x' })).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
        await expect(client.chat.completions.create({ model: 'dall-e-3', messages: [{ role: 'user', content: 'x' }] }))
            .rejects.toMatchObject({ status: 404, message: expect.stringContaining('an image model: use POST /v1/images/generations') });
        expect(ai.llmCall).not.toHaveBeenCalled();
    });
});

describe('LlmProvider.generateImage + pipeline', () => {
    function provider(generateImage) {
        const p = new LlmProvider();
        p.register({ id: 'Img', card: { models: [{ id: 'img', type: 'image', price: { perImage: 0.04 } }] }, send: jest.fn(),
            generateImage: generateImage ?? jest.fn(async (_k, { n }) => ({ data: Array.from({ length: n ?? 1 }, () => ({ b64_json: 'AA' })) })) });
        return p;
    }

    test('images are counted in usage; a bad answer → 502; an LLM without it → 400', async () => {
        const out = await provider().generateImage({ llm: { id: 'Img', model: 'img' }, prompt: 'x', n: 3 }, 'k');
        expect(out.usage).toMatchObject({ images: 3, inputTokens: 0, outputTokens: 0 });
        await expect(provider(jest.fn(async () => ({ data: [{}] }))).generateImage({ llm: { id: 'Img', model: 'img' }, prompt: 'x' }, 'k')).rejects.toMatchObject({ httpStatus: 502 });
        const none = new LlmProvider();
        none.register({ id: 'Chat', card: { models: [{ id: 'c' }] }, send: jest.fn() });
        await expect(none.generateImage({ llm: { id: 'Chat', model: 'c' }, prompt: 'x' }, 'k')).rejects.toMatchObject({ httpStatus: 400, code: 'IMAGES_NOT_SUPPORTED' });
    });

    test('Secure Data protects the prompt; cost per image', async () => {
        const generateImage = jest.fn(async () => ({ data: [{ url: 'u' }, { url: 'u' }] }));
        const llmProvider = provider(generateImage);
        const guard = { protect: async (req) => ({ request: { ...req, messages: req.messages.map(m => ({ ...m, content: m.content.replace('ana@acme.com', '<EMAIL_ADDRESS>') })) }, redactedRequest: req, session: null }) };
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKey: async () => 'k' }, secureDataGuard: guard, retryPolicy: new LlmRetryPolicy(),
            stages: [new CostStage(await new PriceCatalog({ llmProvider }).init())] });
        const { response, context } = await pipeline.generateImage({ llm: { id: 'Img', model: 'img' }, prompt: 'retrato para ana@acme.com', n: 2 }, { origin: { username: 'u' } });
        expect(generateImage.mock.calls[0][1].prompt).toBe('retrato para <EMAIL_ADDRESS>');
        expect(response.data).toHaveLength(2);
        expect(context.route).toBe('openai.images');
        expect(context.costMicroUsd).toBe(80000); // 2 × 0.04 USD
    });
});

describe('Pricing and estimates for non-token units', () => {
    test('Price: audioPerMinute / perImage make input/output optional; old version ids unchanged', () => {
        expect(Price.normalize({ audioPerMinute: 0.006 })).toMatchObject({ input: 0, output: 0, audioPerMinute: 0.006 });
        expect(() => Price.normalize({ output: 1 })).toThrow(/"input" is required/);
        // a token-only price keeps the version it had before unit prices existed
        const legacy = Price.normalize({ input: 3, output: 15 });
        const crypto = require('crypto');
        expect(Price.version(legacy)).toBe(crypto.createHash('sha256').update(JSON.stringify([3, 15, null, null, null])).digest('hex').slice(0, 10));
        expect(Price.version(Price.normalize({ input: 3, output: 15, perImage: 0.04 }))).not.toBe(Price.version(legacy));
    });

    test('CostCalculator: minutes of audio and images', () => {
        expect(CostCalculator.costMicroUsd({ audioDurationSeconds: 90 }, { input: 0, output: 0, audioPerMinute: 0.006 })).toBe(9000);
        expect(CostCalculator.costMicroUsd({ images: 2, inputTokens: 10 }, { input: 5, output: 40, perImage: 0.04 })).toBe(80050);
    });

    test('TokenEstimate ignores attachments (data: URLs)', () => {
        const big = `data:audio/wav;base64,${'A'.repeat(1_000_000)}`;
        const est = TokenEstimate.of({ messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: big } }, { type: 'text', text: 'hola' }] }] });
        expect(est.inputTokens).toBeLessThan(100);
    });
});
