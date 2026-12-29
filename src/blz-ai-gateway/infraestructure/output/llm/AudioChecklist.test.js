// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// the real adapters against a local fake of
// each provider's HTTP API (or its mocked SDK), through LlmProvider + LlmCallPipeline with the cost
// stage priced from the real cards — what reaches the provider and what the call costs.
const http = require('http');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const OpenAiAudioAdapter = require('./OpenAiAudioAdapter');
const AzureOpenAiAdapter = require('./AzureOpenAiAdapter');
const ElevenLabsAdapter = require('./ElevenLabsAdapter');
const GeminiAdapter = require('./GeminiAdapter');
const { startFakeElevenLabsRest } = require('./realtime/elevenlabs/testSupport/fakeElevenLabs');
const OpenAiAudio = require('../../input/aiGateway/openai/OpenAiAudio');
const LlmProvider = require('../../../application/core/LlmProvider');
const LlmCallPipeline = require('../../../application/core/llm/LlmCallPipeline');
const CostStage = require('../../../application/core/finops/CostStage');
const PriceCatalog = require('../../../application/core/finops/PriceCatalog');

// ─── Fake OpenAI audio API: /v1/audio/transcriptions (multipart) and /v1/audio/speech ─────────
function startFakeOpenAiAudio() {
    const fake = { requests: [], speechContentType: null };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks);
            if (req.url === '/v1/audio/transcriptions') {
                const text = raw.toString('latin1');
                const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(text)?.[1] ?? null;
                const file = /name="file"; filename="([^"]+)"\r\nContent-Type: ([^\r]+)/.exec(text);
                const r = { url: req.url, headers: req.headers, model: field('model'), responseFormat: field('response_format'), prompt: field('prompt'), language: field('language'), filename: file?.[1], contentType: file?.[2] };
                fake.requests.push(r);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(r.model.includes('transcribe')
                    ? { text: 'hola', usage: { type: 'tokens', input_tokens: 120, input_token_details: { text_tokens: 20, audio_tokens: 100 }, output_tokens: 30, total_tokens: 150 } }
                    : { text: 'hola', duration: 90, language: 'spanish' }));
                return;
            }
            if (req.url === '/v1/audio/speech') {
                const body = JSON.parse(raw.toString());
                fake.requests.push({ url: req.url, headers: req.headers, body });
                res.writeHead(200, fake.speechContentType ? { 'content-type': fake.speechContentType } : {});
                res.end(Buffer.from(`audio-${body.response_format}`));
                return;
            }
            res.writeHead(404); res.end();
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ fake, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}

const KEYS = { getApiKeyEntry: async () => ({ apiKey: 'sk-test', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'sk-test' };
// Secure Data stand-in: masks e-mail addresses in every text block (what the real guard does with a MASK rule).
const MASK = (s) => s.replace(/[\w.]+@[\w.]+/g, '<EMAIL_ADDRESS>');
const guard = {
    protect: async (req) => ({
        request: { ...req, ...(req.messages ? { messages: req.messages.map(m => ({ ...m, content: Array.isArray(m.content) ? m.content.map(b => (b.type === 'text' ? { ...b, text: MASK(b.text) } : b)) : MASK(String(m.content)) })) } : {}) },
        redactedRequest: req, session: null,
    }),
    restore: async (r) => ({ response: r, redactedResponse: r }),
};

async function pipelineFor(...adapters) {
    const llmProvider = new LlmProvider();
    for (const a of adapters) llmProvider.register(a);
    const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: KEYS, secureDataGuard: guard, stages: [new CostStage(await new PriceCatalog({ llmProvider }).init())] });
    return pipeline;
}
const multipart = (payload, filename, type) => ({ filename, headers: { 'content-type': type }, payload });
const transcribe = (pipeline, model, file, extra = {}) => {
    const { request } = OpenAiAudio.toTranscriptionRequest({ model, file, ...extra });
    request.llm = { id: 'OpenAiAudio', model };
    return pipeline.execute(request, { origin: { username: 'ana' } }, { route: 'openai.audio.transcriptions' });
};

describe('OpenAI speech-to-text through the pipeline (real OpenAiAudioAdapter, card prices)', () => {
    let srv, pipeline;
    beforeAll(async () => { srv = await startFakeOpenAiAudio(); pipeline = await pipelineFor(new OpenAiAudioAdapter(srv.url)); });
    afterAll(() => srv.close());
    beforeEach(() => { srv.fake.requests.length = 0; });
    const wav = () => multipart(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(32)]), 'a.wav', 'audio/wav');

    test('Whisper: verbose_json, billed by minute (audioSeconds) from the card price', async () => {
        const { response, context } = await transcribe(pipeline, 'whisper-1', wav());
        expect(response.message).toBe('hola');
        expect(srv.fake.requests[0]).toMatchObject({ model: 'whisper-1', responseFormat: 'verbose_json' });
        expect(srv.fake.requests[0].headers.authorization).toBe('Bearer sk-test');
        expect(response.usage).toMatchObject({ audioDurationSeconds: 90 });
        expect(context.costMicroUsd).toBe(9000); // 1.5 min × $0.006
    });

    test('gpt-4o-transcribe / -mini-transcribe: asked with json (no 400), billed by tokens with audioInput', async () => {
        const full = await transcribe(pipeline, 'gpt-4o-transcribe', wav());
        expect(srv.fake.requests[0]).toMatchObject({ model: 'gpt-4o-transcribe', responseFormat: 'json' });
        expect(full.response.usage).toMatchObject({ inputTokens: 20, audioInputTokens: 100, outputTokens: 30 });
        expect(full.context.costMicroUsd).toBe(20 * 2.5 + 100 * 6 + 30 * 10);
        const mini = await transcribe(pipeline, 'gpt-4o-mini-transcribe', wav());
        expect(srv.fake.requests[1]).toMatchObject({ model: 'gpt-4o-mini-transcribe', responseFormat: 'json' });
        expect(mini.context.costMicroUsd).toBe(20 * 1.25 + 100 * 3 + 30 * 5);
    });

    test('STT con language y prompt: both reach the provider; the prompt only after Secure Data', async () => {
        await transcribe(pipeline, 'whisper-1', wav(), { language: 'es', prompt: 'cliente ana@acme.com, cuenta 7' });
        expect(srv.fake.requests[0]).toMatchObject({ language: 'es', prompt: 'cliente <EMAIL_ADDRESS>, cuenta 7' });
    });

    test.each([
        ['WAV', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16)]), 'blob.wav', 'audio/wav'],
        ['MP3 (ID3)', Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)]), 'blob.mp3', 'audio/mpeg'],
        ['MP3 (frame sync)', Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(20)]), 'blob.mp3', 'audio/mpeg'],
        ['WebM', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20)]), 'blob.webm', 'audio/webm'],
        ['FLAC', Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(20)]), 'blob.flac', 'audio/flac'],
        ['M4A', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(20)]), 'blob.m4a', 'audio/mp4'],
        ['OGG/Opus', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]), 'blob.ogg', 'audio/ogg'],
    ])('Otros formatos: %s without extension, as application/octet-stream, reaches the provider with its real extension and type', async (_, bytes, filename, contentType) => {
        await transcribe(pipeline, 'whisper-1', multipart(bytes, 'blob', 'application/octet-stream'));
        expect(srv.fake.requests[0]).toMatchObject({ filename, contentType });
    });
});

describe('OpenAI text-to-speech (real OpenAiAudioAdapter, card prices)', () => {
    let srv, pipeline;
    beforeAll(async () => { srv = await startFakeOpenAiAudio(); pipeline = await pipelineFor(new OpenAiAudioAdapter(srv.url)); });
    afterAll(() => srv.close());

    test('TTS /v1/audio/speech: without response_format → mp3, audio/mpeg (the provider\'s own type wins when it sends one)', async () => {
        srv.fake.speechContentType = null;
        const { response } = await pipeline.speak({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'hola', voice: 'nova' }, {});
        expect(response.contentType).toBe('audio/mpeg');
        expect(response.buffer.toString()).toBe('audio-mp3');
        expect(srv.fake.requests.at(-1).body).toMatchObject({ model: 'tts-1', input: 'hola', voice: 'nova', response_format: 'mp3' });
        srv.fake.speechContentType = 'audio/x-provider';
        expect((await pipeline.speak({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'hola' }, {})).response.contentType).toBe('audio/x-provider');
    });

    // Regression: a speech `responseFormat` (mp3|wav|opus…) used to be taken for a structured output
    // request → 400 STRUCTURED_OUTPUT_NOT_SUPPORTED on adapters without supportsStructuredOutputs.
    test.each([['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['opus', 'audio/ogg'], ['flac', 'audio/flac']])(
        'TTS /v1/audio/speech: %s → Content-Type %s', async (format, type) => {
            srv.fake.speechContentType = null;
            const { response } = await pipeline.speak({ llm: { id: 'OpenAiAudio', model: 'tts-1' }, input: 'hola', voice: 'nova', responseFormat: format }, {});
            expect(response.contentType).toBe(type);
            expect(srv.fake.requests.at(-1).body).toMatchObject({ response_format: format });
        });

    test('TTS: the text goes through Secure Data and is billed per character (card price)', async () => {
        srv.fake.speechContentType = null;
        const { context } = await pipeline.speak({ llm: { id: 'OpenAiAudio', model: 'tts-1-hd' }, input: 'escribí a ana@acme.com', voice: 'alloy' }, {});
        expect(srv.fake.requests.at(-1).body.input).toBe('escribí a <EMAIL_ADDRESS>');
        expect(context.costMicroUsd).toBe('escribí a <EMAIL_ADDRESS>'.length * 30);
    });
});

describe('Azure STT/TTS (the deployment and api-version on the wire)', () => {
    const cfg = {
        endpoint: 'https://res.openai.azure.com/', apiVersion: '2025-03-01-preview',
        deployments: {
            whisper: { deployment: 'whisper-dep', type: 'audio', price: { audioPerMinute: 0.006 } },
            transcribe: { deployment: 'gpt-4o-transcribe-dep', type: 'audio' },
            tts: { deployment: 'tts-dep', type: 'speech', price: { perMillionCharacters: 15 } },
        },
    };
    function withFetch(adapter, reply) {
        const calls = [];
        const real = adapter._client.bind(adapter);
        jest.spyOn(adapter, '_client').mockImplementation((key) => {
            const client = real(key);
            client.fetch = async (url, init) => { if (!String(url).startsWith('https://')) return fetch(url, init); calls.push({ url: String(url), init }); return reply(String(url), init); };
            return client;
        });
        return calls;
    }
    const header = (init, name) => (init.headers instanceof Headers ? init.headers.get(name) : init.headers[name]);

    test('Azure STT: the whisper deployment, api-version and api-key; verbose_json; language', async () => {
        const azure = new AzureOpenAiAdapter(cfg);
        const calls = withFetch(azure, () => new Response(JSON.stringify({ text: 'hola', duration: 30 }), { status: 200, headers: { 'content-type': 'application/json' } }));
        const pipeline = await pipelineFor(azure);
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'AzureOpenAI/whisper', file: multipart(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]), 'blob', 'application/octet-stream'), language: 'es' });
        request.llm = { id: 'AzureOpenAI', model: 'whisper' };
        const { response } = await pipeline.execute(request, {}, { route: 'openai.audio.transcriptions' });
        expect(response.message).toBe('hola');
        expect(calls[0].url).toBe('https://res.openai.azure.com/openai/deployments/whisper-dep/audio/transcriptions?api-version=2025-03-01-preview');
        expect(header(calls[0].init, 'api-key')).toBe('sk-test');
        const form = calls[0].init.body;
        expect(form.get('model')).toBe('whisper-dep');
        expect(form.get('response_format')).toBe('verbose_json');
        expect(form.get('language')).toBe('es');
        expect(form.get('file').name).toBe('blob.ogg');
    });

    test('Azure STT: a gpt-4o-transcribe deployment is asked with json', async () => {
        const azure = new AzureOpenAiAdapter(cfg);
        const calls = withFetch(azure, () => new Response(JSON.stringify({ text: 'hola', usage: { type: 'tokens', input_tokens: 10, output_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'AzureOpenAI/transcribe', file: multipart(Buffer.from('RIFF0000WAVEdata'), 'a.wav', 'audio/wav') });
        request.llm = { id: 'AzureOpenAI', model: 'transcribe' };
        await (await pipelineFor(azure)).execute(request, {}, { route: 'openai.audio.transcriptions' });
        expect(calls[0].init.body.get('response_format')).toBe('json');
    });

    test('Azure TTS: the tts deployment on the wire, Content-Type of the format', async () => {
        const azure = new AzureOpenAiAdapter(cfg);
        const calls = withFetch(azure, () => new Response(Buffer.from('RIFFwav'), { status: 200, headers: { 'content-type': 'audio/wav' } }));
        const { response } = await (await pipelineFor(azure)).speak({ llm: { id: 'AzureOpenAI', model: 'tts' }, input: 'hola', responseFormat: 'wav' }, {});
        expect(calls[0].url).toBe('https://res.openai.azure.com/openai/deployments/tts-dep/audio/speech?api-version=2025-03-01-preview');
        expect(JSON.parse(calls[0].init.body)).toMatchObject({ model: 'tts-dep', input: 'hola', voice: 'alloy', response_format: 'wav' });
        expect(response.contentType).toBe('audio/wav');
    });
    // Regression: a card model declared as "{adapterId}/{model}" is priced when the call names it
    // without the prefix (PriceCatalog._catalogId) — it used to come out unpriced (costMicroUsd null).
    test('Azure STT/TTS: billed with the deployment price', async () => {
        const azure = new AzureOpenAiAdapter(cfg);
        withFetch(azure, (url) => (url.includes('/audio/speech')
            ? new Response(Buffer.from('RIFFwav'), { status: 200, headers: { 'content-type': 'audio/wav' } })
            : new Response(JSON.stringify({ text: 'hola', duration: 30 }), { status: 200, headers: { 'content-type': 'application/json' } })));
        const pipeline = await pipelineFor(azure);
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'AzureOpenAI/whisper', file: multipart(Buffer.from('RIFF0000WAVEdata'), 'a.wav', 'audio/wav') });
        request.llm = { id: 'AzureOpenAI', model: 'whisper' };
        expect((await pipeline.execute(request, {}, { route: 'openai.audio.transcriptions' })).context.costMicroUsd).toBe(3000); // 0.5 min × $0.006
        expect((await pipeline.speak({ llm: { id: 'AzureOpenAI', model: 'tts' }, input: 'hola' }, {})).context.costMicroUsd).toBe(4 * 15);
    });
});

describe('ElevenLabs TTS', () => {
    let rest;
    beforeAll(async () => { rest = await startFakeElevenLabsRest({ ttsBytes: 320 }); });
    afterAll(() => rest.close());

    test('ElevenLabs TTS: eleven_flash_v2_5 through the pipeline, billed with ttsPrice', async () => {
        const pipeline = await pipelineFor(new ElevenLabsAdapter({ apiUrl: rest.url, ttsPrice: { perMillionCharacters: 100 } }));
        const { response, context } = await pipeline.speak({ llm: { id: 'ElevenLabs', model: 'eleven_flash_v2_5' }, input: 'hola ana@acme.com', voice: 'abcdefghij1234567890' }, {});
        expect(response.contentType).toBe('audio/mpeg');
        expect(rest.requests.at(-1).body).toMatchObject({ text: 'hola <EMAIL_ADDRESS>', model_id: 'eleven_flash_v2_5' });
        expect(context.costMicroUsd).toBe('hola <EMAIL_ADDRESS>'.length * 100);
    });
});

describe('Gemini STT', () => {
    afterEach(() => jest.restoreAllMocks());

    test('Gemini STT: Gemini/gemini-2.5-flash (type audio) resolves and transcribes, usage in tokens', async () => {
        const generateContent = jest.fn(async () => ({ response: { text: () => 'hola', usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 5 } } }));
        const getModel = jest.spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel').mockReturnValue({ generateContent });
        const gemini = new GeminiAdapter();
        const llmProvider = new LlmProvider();
        llmProvider.register(gemini);
        const target = llmProvider.resolveModel('Gemini/gemini-2.5-flash');
        expect(target).toMatchObject({ adapterId: 'Gemini', providerModel: 'gemini-2.5-flash', type: 'audio' });
        const pipeline = await pipelineFor(gemini);
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'Gemini/gemini-2.5-flash', file: multipart(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]), 'blob', 'application/octet-stream'), language: 'es' });
        request.llm = { id: 'Gemini', model: target.providerModel };
        const { response } = await pipeline.execute(request, {}, { route: 'openai.audio.transcriptions' });
        expect(response).toMatchObject({ message: 'hola', usage: { inputTokens: 0, audioInputTokens: 400, outputTokens: 5 } }); // no modality breakdown → all audio
        expect(getModel.mock.calls[0][0].model).toBe('gemini-2.5-flash');
        expect(generateContent.mock.calls[0][0].contents[0].parts[0].inlineData.mimeType).toBe('audio/ogg'); // never application/octet-stream (Gemini → 400)
    });

    test('Gemini STT: the audio tokens are billed at the audio price of the model, never at the text one', async () => {
        const usageMetadata = { promptTokenCount: 420, candidatesTokenCount: 10, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 400 }, { modality: 'TEXT', tokenCount: 20 }] };
        jest.spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel').mockReturnValue({ generateContent: jest.fn(async () => ({ response: { text: () => 'hola', usageMetadata } })) });
        const gemini = new GeminiAdapter();
        const pipeline = await pipelineFor(gemini);
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'Gemini/gemini-2.5-flash', file: multipart(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(20)]), 'a.ogg', 'audio/ogg') });
        request.llm = { id: 'Gemini', model: 'gemini-2.5-flash' };
        const { response, context } = await pipeline.execute(request, {}, { route: 'openai.audio.transcriptions' });
        expect(response.usage).toMatchObject({ inputTokens: 20, audioInputTokens: 400, outputTokens: 10 });
        const price = gemini.card.models.find(m => m.id === 'gemini-2.5-flash').price;
        expect(context.costMicroUsd).toBe(Math.round(20 * price.input + 400 * price.audioInput + 10 * price.output));
    });
});
