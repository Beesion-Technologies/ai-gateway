// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const GeminiAdapter = require('./GeminiAdapter');
const { pcmToWav } = require('./base/Speech');

const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
const answer = (mimeType, bytes) => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType, data: bytes.toString('base64') } }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 9 } }) });

describe('GeminiAdapter.speak', () => {
    const realFetch = global.fetch;
    afterEach(() => { global.fetch = realFetch; });

    test('raw PCM (older models) gets a WAV header, or goes as is for pcm', async () => {
        global.fetch = jest.fn(async () => answer('audio/L16;codec=pcm;rate=24000', pcm));
        const a = new GeminiAdapter();
        const wav = await a.speak('k', { model: 'gemini-2.5-flash-preview-tts', input: 'hola' });
        expect(wav.contentType).toBe('audio/wav');
        expect(wav.buffer.equals(pcmToWav(pcm, { sampleRate: 24000 }))).toBe(true);
        const raw = await a.speak('k', { model: 'gemini-2.5-flash-preview-tts', input: 'hola', responseFormat: 'pcm' });
        expect(raw.buffer.equals(pcm)).toBe(true);
    });

    test('an audio/wav answer (gemini-3.8-flash-tts) is never wrapped again; pcm is its data chunk', async () => {
        const wavIn = pcmToWav(pcm, { sampleRate: 24000 });
        global.fetch = jest.fn(async () => answer('audio/wav', wavIn));
        const a = new GeminiAdapter();
        const wav = await a.speak('k', { input: 'hola' });
        expect(wav.buffer.equals(wavIn)).toBe(true);
        expect(wav.contentType).toBe('audio/wav');
        expect(global.fetch.mock.calls[0][0]).toContain('/models/gemini-3.8-flash-tts:generateContent');
        const raw = await a.speak('k', { input: 'hola', responseFormat: 'pcm' });
        expect(raw.buffer.equals(pcm)).toBe(true);
        expect(raw.contentType).toBe('audio/L16;rate=24000');
    });
});
