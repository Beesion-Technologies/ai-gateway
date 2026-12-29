// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockPost = jest.fn();

jest.mock('axios', () => ({ post: (...args) => mockPost(...args) }));

const KokoroAdapter = require('./KokoroAdapter');

describe('KokoroAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new KokoroAdapter('http://kokoro.local:8880');
        mockPost.mockReset();
    });

    function textRequest(overrides = {}) {
        return {
            llm: { id: 'Kokoro', ...overrides.llm },
            messages: [{ role: 'user', content: 'Hola, como estas?' }],
            ...overrides
        };
    }

    test('posts JSON to /v1/audio/speech with model/voice/input/response_format and returns a base64 data URL', async () => {
        mockPost.mockResolvedValue({
            data: Buffer.from('FAKE_MP3_BYTES'),
            headers: { 'content-type': 'audio/mpeg' }
        });

        const response = await adapter.send('', textRequest({ llm: { model: 'af_bella' } }));

        expect(mockPost).toHaveBeenCalledTimes(1);
        const [url, payload, config] = mockPost.mock.calls[0];
        expect(url).toBe('http://kokoro.local:8880/v1/audio/speech');
        expect(payload).toEqual({
            model: 'kokoro', voice: 'af_bella', input: 'Hola, como estas?', response_format: 'mp3'
        });
        expect(config.responseType).toBe('arraybuffer');
        expect(response.message).toBe(`data:audio/mpeg;base64,${Buffer.from('FAKE_MP3_BYTES').toString('base64')}`);
        expect(response.stopReason).toBe('end_turn');
        expect(response.usage.characterCount).toBe('Hola, como estas?'.length);
    });

    test('defaults voice to af_bella when llm.model is not set', async () => {
        mockPost.mockResolvedValue({ data: Buffer.from('x'), headers: {} });

        await adapter.send('', textRequest());

        const [, payload] = mockPost.mock.calls[0];
        expect(payload.voice).toBe('af_bella');
    });

    test('extracts text from a content-block array, ignoring non-text blocks', async () => {
        mockPost.mockResolvedValue({ data: Buffer.from('x'), headers: {} });

        await adapter.send('', {
            llm: { id: 'Kokoro' },
            messages: [{ role: 'user', content: [
                { type: 'text', text: 'hola' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } }
            ] }]
        });

        const [, payload] = mockPost.mock.calls[0];
        expect(payload.input).toBe('hola');
    });

    test('sends the apiKey as a Bearer Authorization header when provided', async () => {
        mockPost.mockResolvedValue({ data: Buffer.from('x'), headers: {} });

        await adapter.send('secret', textRequest());

        const [, , config] = mockPost.mock.calls[0];
        expect(config.headers.Authorization).toBe('Bearer secret');
    });

    test('throws when the user message text is empty', async () => {
        await expect(adapter.send('', {
            llm: { id: 'Kokoro' },
            messages: [{ role: 'user', content: '   ' }]
        })).rejects.toThrow('empty');
    });

    test('throws when there is no user message', async () => {
        await expect(adapter.send('', {
            llm: { id: 'Kokoro' },
            messages: [{ role: 'assistant', content: 'hi' }]
        })).rejects.toThrow('No user message found');
    });

    test('wraps a non-2xx service response into an Error carrying the HTTP status', async () => {
        const err = new Error('Request failed');
        err.response = { status: 500, data: Buffer.from('server error') };
        mockPost.mockRejectedValue(err);

        await expect(adapter.send('', textRequest())).rejects.toMatchObject({
            status: 500,
            message: expect.stringContaining('500')
        });
    });

    test('resolves the base URL from BLZ_AI_LLM_KOKORO_SERVICE_URL when no constructor arg is given', () => {
        process.env.BLZ_AI_LLM_KOKORO_SERVICE_URL = 'http://from-env:9000';
        try {
            expect(new KokoroAdapter().serviceUrl).toBe('http://from-env:9000');
        } finally {
            delete process.env.BLZ_AI_LLM_KOKORO_SERVICE_URL;
        }
    });

    test('falls back to the hardcoded default when neither constructor arg nor env var is set', () => {
        delete process.env.BLZ_AI_LLM_KOKORO_SERVICE_URL;
        expect(new KokoroAdapter().serviceUrl).toBe('http://kokoro-fastapi:8880');
    });
});
