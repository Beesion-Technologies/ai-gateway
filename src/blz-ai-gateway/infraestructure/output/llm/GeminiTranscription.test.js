// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { GoogleGenerativeAI } = require('@google/generative-ai');
const GeminiAdapter = require('./GeminiAdapter');
const OpenAiAudio = require('../../input/aiGateway/openai/OpenAiAudio');

describe('GeminiAdapter speech-to-text', () => {
    test('a /v1/audio/transcriptions request sends the audio inline with a transcription instruction', async () => {
        const generateContent = jest.fn(async () => ({ response: { text: () => ' hola mundo ', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 3 } } }));
        const spy = jest.spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel').mockReturnValue({ generateContent });
        const { request } = OpenAiAudio.toTranscriptionRequest({ model: 'Gemini/gemini-2.5-flash', file: { payload: Buffer.from('RIFFxxxx'), filename: 'a.wav', headers: { 'content-type': 'audio/wav' } }, language: 'es' });
        request.llm = { id: 'Gemini', model: 'gemini-2.5-flash' };
        const signal = new AbortController().signal;
        const out = await new GeminiAdapter().send('k', request, { signal });
        expect(out).toMatchObject({ message: 'hola mundo', stopReason: 'end_turn', usage: { inputTokens: 0, audioInputTokens: 40, outputTokens: 3 } });
        const [body, opts] = generateContent.mock.calls[0];
        expect(body.contents[0].parts[0].inlineData.mimeType).toBe('audio/wav');
        expect(body.contents[0].parts[1].text).toMatch(/Transcribe.*"es"/s);
        expect(opts.signal).toBe(signal);
        spy.mockRestore();
    });
});
