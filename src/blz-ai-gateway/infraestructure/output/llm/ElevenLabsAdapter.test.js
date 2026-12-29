// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ElevenLabsAdapter = require('./ElevenLabsAdapter.js');
const LlmProvider = require('../../../application/core/LlmProvider.js');
const OpenAIAdapter = require('./OpenAIAdapter.js');
const AzureOpenAiAdapter = require('./AzureOpenAiAdapter.js');
const { startFakeElevenLabsRest } = require('./realtime/elevenlabs/testSupport/fakeElevenLabs.js');

const VOICE = 'abcdefghij1234567890';

describe('ElevenLabsAdapter', () => {
    const adapter = new ElevenLabsAdapter({
        agents: { ASTERISK: 'agent_asterisk', whatsapp: { agentId: 'agent_whatsapp', price: { audioPerMinute: 0.1 } } },
        price: { audioPerMinute: 0.08 },
        ttsPrice: { perMillionCharacters: 100 },
    });

    test('card: one realtime model per channel (+ the one chosen by channel) and the speech models, no collisions', () => {
        const models = adapter.card.models;
        expect(models.map(m => [m.id, m.type])).toEqual([
            ['ElevenLabs/agent', 'realtime'], ['ElevenLabs/agent-asterisk', 'realtime'], ['ElevenLabs/agent-whatsapp', 'realtime'],
            ['eleven_flash_v2_5', 'speech'], ['eleven_multilingual_v2', 'speech'],
        ]);
        expect(models[1].price).toEqual({ audioPerMinute: 0.08 });
        expect(models[2].price).toEqual({ audioPerMinute: 0.1 });
        expect(models[3].price).toEqual({ perMillionCharacters: 100 });

        const provider = new LlmProvider();
        provider.register(new OpenAIAdapter());
        provider.register(new AzureOpenAiAdapter({ endpoint: 'https://x.openai.azure.com', deployments: { realtime: { deployment: 'r', type: 'realtime' } } }));
        provider.register(adapter);
        expect(provider.resolveModel('ElevenLabs/agent-whatsapp')).toMatchObject({ adapterId: 'ElevenLabs', providerModel: 'agent-whatsapp', type: 'realtime' });
        expect(provider.resolveModel('eleven_flash_v2_5')).toMatchObject({ adapterId: 'ElevenLabs', type: 'speech' });
    });

    test('no agents configured: only the speech models', () => {
        expect(new ElevenLabsAdapter({}).card.models.map(m => m.type)).toEqual(['speech', 'speech']);
    });

    test('the agent: explicit model first, else the channel, else ASTERISK', () => {
        expect(adapter.resolveAgent({ model: 'agent-whatsapp', channel: 'ASTERISK' })).toEqual({ channel: 'WHATSAPP', agentId: 'agent_whatsapp' });
        expect(adapter.resolveAgent({ model: 'agent_asterisk' })).toEqual({ channel: 'ASTERISK', agentId: 'agent_asterisk' });
        expect(adapter.resolveAgent({ model: 'WHATSAPP' })).toEqual({ channel: 'WHATSAPP', agentId: 'agent_whatsapp' });
        expect(adapter.resolveAgent({ model: 'agent', channel: 'whatsapp' })).toEqual({ channel: 'WHATSAPP', agentId: 'agent_whatsapp' });
        expect(adapter.resolveAgent({})).toEqual({ channel: 'ASTERISK', agentId: 'agent_asterisk' });
        expect(() => adapter.resolveAgent({ channel: 'TEAMS' })).toThrow(/channel 'TEAMS'/);
        expect(() => adapter.resolveAgent({ model: 'agent-teams' })).toThrow(/model "agent-teams"/);
        expect(adapter.resolveAgent({ model: 'agent_runtime_added', channel: 'whatsapp' })).toEqual({ channel: 'WHATSAPP', agentId: 'agent_runtime_added' });
    });

    test('no chat', async () => {
        await expect(adapter.send('k', { messages: [] })).rejects.toMatchObject({ httpStatus: 400 });
    });

    describe('speak', () => {
        let rest;
        beforeAll(async () => { rest = await startFakeElevenLabsRest({ ttsBytes: 480 }); });
        afterAll(() => rest.close());

        test('text-to-speech with the voice, the model and the format asked; the key only in the header', async () => {
            const tts = new ElevenLabsAdapter({ apiUrl: rest.url });
            const out = await tts.speak('xi-key', { model: 'eleven_multilingual_v2', input: 'Hola', voice: VOICE, responseFormat: 'pcm', speed: 1.1 });
            expect(out).toMatchObject({ contentType: 'audio/L16', usage: { characters: 4 } });
            expect(out.buffer.length).toBe(480);
            const req = rest.requests.at(-1);
            expect(req.url).toBe(`/v1/text-to-speech/${VOICE}?output_format=pcm_24000`);
            expect(req.headers['xi-api-key']).toBe('xi-key');
            expect(req.url).not.toContain('xi-key');
            expect(req.body).toEqual({ text: 'Hola', model_id: 'eleven_multilingual_v2', voice_settings: { speed: 1.1 } });
        });

        test('wav is PCM wrapped in a WAV header; mp3 by default; the default voice when the voice is a name', async () => {
            const tts = new ElevenLabsAdapter({ apiUrl: rest.url, defaultVoice: 'defaultvoice123456789' });
            const wav = await tts.speak('k', { model: 'eleven_flash_v2_5', input: 'x', voice: 'alloy', responseFormat: 'wav' });
            expect(wav.buffer.subarray(0, 4).toString()).toBe('RIFF');
            expect(wav.buffer.length).toBe(480 + 44);
            expect(rest.requests.at(-1).url).toBe('/v1/text-to-speech/defaultvoice123456789?output_format=pcm_24000');
            const mp3 = await tts.speak('k', { model: 'eleven_flash_v2_5', input: 'x' });
            expect(mp3.contentType).toBe('audio/mpeg');
            expect(rest.requests.at(-1).url).toContain('output_format=mp3_44100_128');
        });

        test('no voice id, an unsupported format or an ElevenLabs error are errors', async () => {
            const tts = new ElevenLabsAdapter({ apiUrl: rest.url });
            await expect(tts.speak('k', { model: 'm', input: 'x', voice: 'alloy' })).rejects.toMatchObject({ httpStatus: 400 });
            await expect(tts.speak('k', { model: 'm', input: 'x', voice: VOICE, responseFormat: 'flac' })).rejects.toMatchObject({ httpStatus: 400 });
            rest.fail = true;
            try {
                await expect(tts.speak('k', { model: 'm', input: 'x', voice: VOICE })).rejects.toMatchObject({ status: 500 });
            } finally { rest.fail = false; }
        });
    });
});
