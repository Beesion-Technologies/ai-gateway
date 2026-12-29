// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OpenAiSpeech = require('./OpenAiSpeech');
const LlmProvider = require('../../../../application/core/LlmProvider');
const LlmCallPipeline = require('../../../../application/core/llm/LlmCallPipeline');
const CostCalculator = require('../../../../application/core/finops/CostCalculator');
const Price = require('../../../../application/core/finops/Price');
const { pcmToWav } = require('../../../output/llm/base/Speech');
const GeminiAdapter = require('../../../output/llm/GeminiAdapter');
const AiGatewayHttpAdapter = require('../AiGatewayHttpAdapter');

describe('OpenAiSpeech mapper', () => {
    test('maps and validates', () => {
        expect(OpenAiSpeech.toSpeechRequest({ model: 'tts-1', input: 'hola', voice: 'nova', response_format: 'wav', speed: 1.2 }).request)
            .toEqual({ llm: { model: 'tts-1' }, input: 'hola', voice: 'nova', responseFormat: 'wav', speed: 1.2 });
        expect(() => OpenAiSpeech.toSpeechRequest({ model: 'tts-1', input: '' })).toThrow();
        expect(() => OpenAiSpeech.toSpeechRequest({ model: 'tts-1', input: 'x', response_format: 'ogg' })).toThrow(/response_format/);
        expect(() => OpenAiSpeech.toSpeechRequest({ model: 'tts-1', input: 'x', foo: 1 })).toThrow(/Unrecognized/);
        expect(() => OpenAiSpeech.toSpeechRequest({ model: 'tts-1', input: 'x'.repeat(4097) })).toThrow(/4096/);
    });
});

describe('speech through LlmProvider + LlmCallPipeline', () => {
    const adapter = {
        id: 'Tts', card: { id: 'Tts', models: [{ id: 'tts-x', type: 'speech' }] },
        speak: jest.fn(async (key, { input }) => ({ buffer: Buffer.from(`audio:${input}`), contentType: 'audio/mpeg' })),
        send: jest.fn(),
    };
    const provider = new LlmProvider();
    provider.register(adapter);

    test('Secure Data protects the text before the provider; usage counts characters', async () => {
        const guard = { protect: jest.fn(async (req) => ({ request: { ...req, messages: req.messages.map(m => ({ ...m, content: m.content.replace('ana@x.com', '<EMAIL_ADDRESS>') })) }, redactedRequest: req, session: null })) };
        const pipeline = new LlmCallPipeline({ llmProvider: provider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'k', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'k' }, secureDataGuard: guard });
        const { response, context } = await pipeline.speak({ llm: { id: 'Tts', model: 'tts-x' }, input: 'write to ana@x.com', voice: 'v' }, {});
        expect(adapter.speak.mock.calls[0][1].input).toBe('write to <EMAIL_ADDRESS>');
        expect(response.buffer.toString()).toBe('audio:write to <EMAIL_ADDRESS>');
        expect(response.usage.characters).toBe('write to <EMAIL_ADDRESS>'.length);
        expect(context.route).toBe('openai.audio.speech');
    });

    test('an LLM without speak() → 400 SPEECH_NOT_SUPPORTED', async () => {
        const p = new LlmProvider();
        p.register({ id: 'Chat', send: jest.fn() });
        await expect(p.speak({ llm: { id: 'Chat', model: 'm' }, input: 'x' }, 'k')).rejects.toMatchObject({ httpStatus: 400, code: 'SPEECH_NOT_SUPPORTED' });
    });

    test('cost per million characters', () => {
        const price = Price.normalize({ perMillionCharacters: 15 });
        expect(CostCalculator.costMicroUsd({ characters: 1000 }, price)).toBe(15000); // 1000 chars × $15/1M = $0.015
    });
});

describe('Gemini speech', () => {
    test('PCM → WAV header', () => {
        const wav = pcmToWav(Buffer.alloc(480), { sampleRate: 24000 });
        expect(wav.subarray(0, 4).toString()).toBe('RIFF');
        expect(wav.readUInt32LE(24)).toBe(24000);
        expect(wav.length).toBe(524);
    });

    test('key in a header (never in the URL), audio wrapped as wav, unsupported formats rejected', async () => {
        const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(10).toString('base64') } }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 20 } }) });
        const r = await new GeminiAdapter().speak('g-key', { model: 'gemini-2.5-flash-preview-tts', input: 'hola' });
        const [url, init] = fetchSpy.mock.calls[0];
        expect(url).not.toContain('g-key');
        expect(init.headers['x-goog-api-key']).toBe('g-key');
        expect(r.contentType).toBe('audio/wav');
        expect(r.buffer.subarray(0, 4).toString()).toBe('RIFF');
        await expect(new GeminiAdapter().speak('k', { input: 'x', responseFormat: 'mp3' })).rejects.toMatchObject({ status: 400 });
        fetchSpy.mockRestore();
    });
});

describe('POST /v1/audio/speech', () => {
    let adapter, base, ai, logSpy;
    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        ai = {
            llmResolveModel: jest.fn(async (model) => ({ id: model, adapterId: 'OpenAiAudio', providerModel: model, type: model === 'gpt-4o' ? 'chat' : 'speech' })),
            llmSpeak: jest.fn(async () => ({ buffer: Buffer.from('ID3fake'), contentType: 'audio/mpeg', usage: {} })),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });

    test('binary reply with the content type', async () => {
        const res = await fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'tts-1', input: 'hola', voice: 'alloy' }) });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('audio/mpeg');
        expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('ID3fake');
        expect(ai.llmSpeak.mock.calls[0][0]).toEqual({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'hola', voice: 'alloy' });
    });

    test('a chat model → 404 in OpenAI format', async () => {
        const res = await fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o', input: 'hola' }) });
        expect(res.status).toBe(404);
        expect((await res.json()).error.code).toBe('model_not_found');
    });
});
