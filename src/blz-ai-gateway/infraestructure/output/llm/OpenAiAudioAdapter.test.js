// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockPost = jest.fn();

jest.mock('axios', () => ({ post: (...args) => mockPost(...args) }));

const OpenAiAudioAdapter = require('./OpenAiAudioAdapter');

// OpenAiAudioAdapter is a thin WhisperAdapter subclass (same protocol,
// different target) — this only covers what it overrides: id, model,
// default serviceUrl. Request/response handling is WhisperAdapter's,
// already covered by WhisperAdapter.test.js.
describe('OpenAiAudioAdapter', () => {
    let adapter;

    beforeEach(() => {
        adapter = new OpenAiAudioAdapter('https://api.openai.test');
        mockPost.mockReset();
    });

    test('id is "OpenAiAudio" and default model is "whisper-1"', () => {
        expect(adapter.id).toBe('OpenAiAudio');
        expect(adapter.model).toBe('whisper-1');
    });

    test('posts to {serviceUrl}/v1/audio/transcriptions and forwards the apiKey as Bearer', async () => {
        mockPost.mockResolvedValue({ data: { text: 'hello world' } });

        const response = await adapter.send('sk-real-openai-key', {
            llm: { id: 'OpenAiAudio' },
            messages: [
                { role: 'user', content: [
                    { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,UklGRg==' } }
                ] }
            ]
        });

        expect(mockPost).toHaveBeenCalledTimes(1);
        const [url, form, config] = mockPost.mock.calls[0];
        expect(url).toBe('https://api.openai.test/v1/audio/transcriptions');
        expect(form.getHeaders()['content-type']).toMatch(/^multipart\/form-data/);
        expect(config.headers.Authorization).toBe('Bearer sk-real-openai-key');
        expect(response.message).toBe('hello world');
    });

    test('sends "whisper-1" as the model form field when llm.model is not overridden', async () => {
        mockPost.mockResolvedValue({ data: { text: 'ok' } });
        const appendSpy = jest.fn();
        const OriginalFormData = require('form-data');
        jest.spyOn(OriginalFormData.prototype, 'append').mockImplementation(appendSpy);

        await adapter.send('sk-key', {
            llm: { id: 'OpenAiAudio' },
            messages: [
                { role: 'user', content: [
                    { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,UklGRg==' } }
                ] }
            ]
        });

        expect(appendSpy).toHaveBeenCalledWith('model', 'whisper-1');

        OriginalFormData.prototype.append.mockRestore();
    });

    test('response_format: verbose_json for whisper, json for the gpt-4o transcribe models (they reject verbose_json)', async () => {
        const OriginalFormData = require('form-data');
        const appendSpy = jest.spyOn(OriginalFormData.prototype, 'append');
        const audio = [{ role: 'user', content: [{ type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,UklGRg==' } }] }];
        try {
            mockPost.mockResolvedValue({ data: { text: 'ok', duration: 12 } });
            const w = await adapter.send('k', { llm: { id: 'OpenAiAudio', model: 'whisper-1' }, messages: audio });
            expect(appendSpy).toHaveBeenCalledWith('response_format', 'verbose_json');
            expect(w.usage).toMatchObject({ audioDurationSeconds: 12, inputTokens: 0, outputTokens: 0 });

            appendSpy.mockClear();
            mockPost.mockResolvedValue({ data: { text: 'ok', usage: { type: 'tokens', input_tokens: 120, input_token_details: { text_tokens: 20, audio_tokens: 100 }, output_tokens: 30, total_tokens: 150 } } });
            const g = await adapter.send('k', { llm: { id: 'OpenAiAudio', model: 'gpt-4o-transcribe' }, messages: audio });
            expect(appendSpy).toHaveBeenCalledWith('response_format', 'json');
            expect(g.usage).toMatchObject({ inputTokens: 20, audioInputTokens: 100, outputTokens: 30, total: 150, audioDurationSeconds: null });
        } finally {
            appendSpy.mockRestore();
        }
    });

    test('transcriptionFormat / transcriptionUsage', () => {
        const { transcriptionFormat, transcriptionUsage } = require('./base/WhisperCompatibleAdapter');
        expect(transcriptionFormat('whisper-1')).toBe('verbose_json');
        expect(transcriptionFormat('Systran/faster-whisper-large-v3')).toBe('verbose_json');
        expect(transcriptionFormat('gpt-4o-mini-transcribe')).toBe('json');
        expect(transcriptionFormat('stt', 'my-gpt-4o-transcribe-dep')).toBe('json');
        expect(transcriptionUsage({ usage: { type: 'tokens', input_tokens: 50, output_tokens: 5 } })).toMatchObject({ audioInputTokens: 50, inputTokens: 0, outputTokens: 5 });
        expect(transcriptionUsage({ usage: { type: 'duration', seconds: 7 } })).toMatchObject({ audioDurationSeconds: 7, total: 0 });
    });

    test('resolves the base URL from BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL when no constructor arg is given', () => {
        process.env.BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL = 'https://from-env.openai.test';
        try {
            expect(new OpenAiAudioAdapter().serviceUrl).toBe('https://from-env.openai.test');
        } finally {
            delete process.env.BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL;
        }
    });

    test('falls back to the real OpenAI API base when neither constructor arg nor env var is set', () => {
        delete process.env.BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL;
        expect(new OpenAiAudioAdapter().serviceUrl).toBe('https://api.openai.com');
    });
});
