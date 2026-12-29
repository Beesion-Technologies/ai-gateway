// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockPost = jest.fn();

jest.mock('axios', () => ({ post: (...args) => mockPost(...args) }));

const WhisperAdapter = require('./WhisperAdapter');

describe('WhisperAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new WhisperAdapter('http://whisper.local:8000');
        mockPost.mockReset();
    });

    function audioRequest(overrides = {}) {
        return {
            llm: { id: 'Whisper', ...overrides.llm },
            messages: [
                { role: 'user', content: [
                    { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,UklGRg==' } }
                ] }
            ],
            ...overrides
        };
    }

    test('posts multipart/form-data to /v1/audio/transcriptions with the decoded audio as the file field', async () => {
        mockPost.mockResolvedValue({ data: { text: 'hola mundo', duration: 2.5 } });

        const response = await adapter.send('', audioRequest());

        expect(mockPost).toHaveBeenCalledTimes(1);
        const [url, form] = mockPost.mock.calls[0];
        expect(url).toBe('http://whisper.local:8000/v1/audio/transcriptions');
        expect(form.getHeaders()['content-type']).toMatch(/^multipart\/form-data/);
        expect(response.message).toBe('hola mundo');
        expect(response.stopReason).toBe('end_turn');
        expect(response.usage).toEqual(expect.objectContaining({
            inputTokens: 0, outputTokens: 0, total: 0, audioDurationSeconds: 2.5
        }));
    });

    test('accepts the generic "file" content block as an alternative to audio_url', async () => {
        mockPost.mockResolvedValue({ data: { text: 'ok' } });

        const response = await adapter.send('', {
            llm: { id: 'Whisper' },
            messages: [
                { role: 'user', content: [
                    { type: 'file', file: { file_data: 'data:audio/mp3;base64,SGVsbG8=', filename: 'clip.mp3' } }
                ] }
            ]
        });

        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(response.message).toBe('ok');
    });

    test('sends the apiKey as a Bearer Authorization header when provided', async () => {
        mockPost.mockResolvedValue({ data: { text: 'ok' } });

        await adapter.send('secret-key', audioRequest());

        const [, , config] = mockPost.mock.calls[0];
        expect(config.headers.Authorization).toBe('Bearer secret-key');
    });

    test('omits the Authorization header when no apiKey is given', async () => {
        mockPost.mockResolvedValue({ data: { text: 'ok' } });

        await adapter.send('', audioRequest());

        const [, , config] = mockPost.mock.calls[0];
        expect(config.headers.Authorization).toBeUndefined();
    });

    test('throws when the last user message has no audio content block', async () => {
        await expect(adapter.send('', {
            llm: { id: 'Whisper' },
            messages: [{ role: 'user', content: 'no audio here' }]
        })).rejects.toThrow('No audio content block');
    });

    test('throws when there is no user message at all', async () => {
        await expect(adapter.send('', {
            llm: { id: 'Whisper' },
            messages: [{ role: 'assistant', content: 'hi' }]
        })).rejects.toThrow('No user message found');
    });

    test('wraps a non-2xx service response into an Error carrying the HTTP status', async () => {
        const err = new Error('Request failed');
        err.response = { status: 500, data: { error: 'model not loaded' } };
        mockPost.mockRejectedValue(err);

        await expect(adapter.send('', audioRequest())).rejects.toMatchObject({
            status: 500,
            message: expect.stringContaining('500')
        });
    });

    test('propagates network-level errors (no response) unchanged', async () => {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        mockPost.mockRejectedValue(err);

        await expect(adapter.send('', audioRequest())).rejects.toThrow('ECONNREFUSED');
    });

    test('resolves the base URL from BLZ_AI_LLM_WHISPER_SERVICE_URL when no constructor arg is given', () => {
        process.env.BLZ_AI_LLM_WHISPER_SERVICE_URL = 'http://from-env:9000';
        try {
            expect(new WhisperAdapter().serviceUrl).toBe('http://from-env:9000');
        } finally {
            delete process.env.BLZ_AI_LLM_WHISPER_SERVICE_URL;
        }
    });

    test('falls back to the hardcoded default when neither constructor arg nor env var is set', () => {
        delete process.env.BLZ_AI_LLM_WHISPER_SERVICE_URL;
        expect(new WhisperAdapter().serviceUrl).toBe('http://faster-whisper-server:8000');
    });
});
