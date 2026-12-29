// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * The ElevenLabs session against a stand-in for the ElevenLabs WebSocket: a
 * real WebSocket server speaking its protocol. Everything the provider is
 * responsible for is exercised, above all the end of a call: it must never
 * hang up in silence and never before the farewell was heard.
 */
const ElevenLabsAdapter = require('../../ElevenLabsAdapter.js');
const { pcm16ToUlaw, ulawToPcm16 } = require('./audioFormats.js');
const farewellSpeech = require('./farewellSpeech.js');
const { startFakeElevenLabs, startFakeElevenLabsRest, until, wait } = require('./testSupport/fakeElevenLabs.js');

let cfg = {};

function configure(fake, overrides = {}) {
    cfg = {
        agents: { ASTERISK: 'agent_asterisk', WHATSAPP: 'agent_whatsapp' },
        wsUrl: fake.wsUrl,
        connectTimeoutMs: 1000,
        greetingHoldMs: 300,
        farewellDeadlineMs: 400,
        ttsModel: 'eleven_flash_v2_5',
        ttsTimeoutMs: 500,
        audioIdleMs: 40,
        audioMaxIdleMs: 120,
        ...overrides,
    };
}

const GREETING = 'Hola, gracias por llamar.';
const PBX = { inputAudioFormat: 'g711_ulaw', outputAudioFormat: 'g711_ulaw', channel: 'ASTERISK', firstMessage: GREETING };
const METADATA_PCM16K_IN = {
    type: 'conversation_initiation_metadata',
    conversation_initiation_metadata_event: {
        conversation_id: 'conv_1',
        user_input_audio_format: 'pcm_16000',
        agent_output_audio_format: 'ulaw_8000'
    }
};

/** Opens a session the way LlmProvider does and collects what it emits. */
async function openSession(fake, options = {}) {
    const session = await new ElevenLabsAdapter(cfg).openRealtime('test-key', { ...PBX, ...options });
    const events = [];
    const usages = [];

    session.on('event', (event) => events.push(event));
    session.on('usage', (u) => usages.push(u));
    await until(() => fake.socket, 'the provider connection');

    return {
        session,
        events,
        usages,
        ofType: (type) => events.filter((e) => e.type === type),
        types: () => events.map((e) => e.type)
    };
}

/**
 * Takes the call to the point where the agent is listening and the caller can
 * play audio (it asked for the greeting, as AI Voice Gateway does).
 */
async function startConversation(fake, handle, welcome = GREETING) {
    await until(() => fake.ofType('conversation_initiation_client_data').length === 1, 'the initiation message');
    fake.send(METADATA_PCM16K_IN);
    await until(() => handle.ofType('provider.session.updated').length === 1, 'the metadata');
    handle.session.send({ type: 'assistant.text', text: welcome });
}

const chunk = (eventId, bytes = 160, extra = {}) => ({
    type: 'audio',
    audio_event: { audio_base_64: Buffer.alloc(bytes, 0xff).toString('base64'), event_id: eventId, ...extra }
});

const spokenAgentText = 'Perfecto, quedamos así. Muchas gracias por su compromiso y que tenga un excelente día.';

describe('ElevenLabs session', () => {
    let fake;
    let rest;
    let handle;

    let logSpies;

    beforeAll(() => { logSpies = ['log', 'info', 'warn', 'error', 'debug'].map((m) => jest.spyOn(console, m).mockImplementation(() => {})); });
    afterAll(() => logSpies.forEach((s) => s.mockRestore()));

    beforeEach(async () => {
        fake = await startFakeElevenLabs();
        rest = await startFakeElevenLabsRest();
        farewellSpeech.clearVoiceCache();
        configure(fake, { apiUrl: rest.url });
    });

    afterEach(async () => {
        if (handle) {
            handle.session.close();
            handle = null;
        }

        await fake.close();
        await rest.close();
    });

    describe('connection', () => {
        test('connects with the key and the agent of the channel', async () => {
            handle = await openSession(fake, { channel: 'ASTERISK' });
            expect(fake.url).toBe('/v1/convai/conversation?agent_id=agent_asterisk');
            expect(fake.headers['xi-api-key']).toBe('test-key');

            handle.session.close();
            await wait(30);
            handle = await openSession(fake, { channel: 'WHATSAPP', inputAudioFormat: 'pcm16', outputAudioFormat: 'pcm16' });
            expect(fake.url).toBe('/v1/convai/conversation?agent_id=agent_whatsapp');
        });

        test('no agent or an unsupported format fail with a clear 400 before any call', async () => {
            configure(fake, { agents: { ASTERISK: 'agent_asterisk' } });
            await expect(new ElevenLabsAdapter(cfg).openRealtime('k', { ...PBX, channel: 'WHATSAPP' }))
                .rejects.toMatchObject({ httpStatus: 400, code: 'REALTIME_AGENT_NOT_CONFIGURED', message: expect.stringMatching(/No ElevenLabs agent/) });

            configure(fake);
            await expect(new ElevenLabsAdapter(cfg).openRealtime('k', { ...PBX, inputAudioFormat: 'opus' }))
                .rejects.toMatchObject({ httpStatus: 400, code: 'REALTIME_AUDIO_FORMAT_UNSUPPORTED', message: expect.stringMatching(/Unsupported audio format/) });
            expect(fake.socket).toBeNull();
        });

        test('a rejected key is an error with the HTTP status (the gateway classifies it)', async () => {
            const { WebSocketServer } = require('ws');
            const http = require('http');
            const server = http.createServer();
            const wss = new WebSocketServer({ noServer: true });
            server.on('upgrade', (req, socket) => { socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); });
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            configure(fake, { wsUrl: `ws://127.0.0.1:${server.address().port}/x` });
            await expect(new ElevenLabsAdapter(cfg).openRealtime('bad', PBX)).rejects.toMatchObject({ status: 401 });
            wss.close();
            await new Promise((r) => server.close(r));
        });

        test('the abort signal of the gateway (open timeout) stops the opening', async () => {
            configure(fake, { wsUrl: 'ws://10.255.255.1:9/x', connectTimeoutMs: 5000 });
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 50);
            await expect(new ElevenLabsAdapter(cfg).openRealtime('k', PBX, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
        });

        test('when ElevenLabs refuses the conversation, the reason of the close reaches the caller', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');

            const closed = new Promise((r) => handle.session.once('close', r));

            fake.socket.close(1008, "Override for field 'first_message' is not allowed by config.");
            await until(() => handle.ofType('error').length === 1, 'the error');
            expect(await closed).toEqual({ code: 1008, reason: "Override for field 'first_message' is not allowed by config." });

            expect(handle.ofType('error')[0].message).toContain('1008');
            expect(handle.ofType('error')[0].message).toContain("Override for field 'first_message' is not allowed");
            expect(handle.ofType('error')[0].details).toEqual({
                code: 1008,
                reason: "Override for field 'first_message' is not allowed by config."
            });
        });

        test('a normal close, or one we asked for, is not reported as an error', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');

            fake.socket.close(1000, 'bye');
            await wait(80);
            handle.session.close();
            await wait(30);

            expect(handle.ofType('error')).toHaveLength(0);
        });

        test('an unreachable ElevenLabs is an error, not a hang', async () => {
            configure(fake, { wsUrl: 'ws://127.0.0.1:1/x', connectTimeoutMs: 300 });

            await expect(new ElevenLabsAdapter(cfg).openRealtime('k', PBX)).rejects.toThrow();
        });
    });

    describe('starting the conversation', () => {
        test('starts at once with the greeting announced in session.start, the prompt, language and voice', async () => {
            handle = await openSession(fake, {
                firstMessage: 'Hola Daiane, gracias por llamar.',
                instructions: 'You are Carol.',
                transcriptionLanguage: 'es',
                voice: 'abcdefghij1234567890'
            });

            // No waiting for the caller: ElevenLabs starts on its own otherwise.
            await until(() => fake.received.length === 1, 'the initiation message', 100);

            expect(fake.received[0]).toEqual({
                type: 'conversation_initiation_client_data',
                conversation_config_override: {
                    agent: {
                        first_message: 'Hola Daiane, gracias por llamar.',
                        prompt: { prompt: 'You are Carol.' },
                        language: 'es'
                    },
                    tts: { voice_id: 'abcdefghij1234567890' }
                }
            });
        });

        test('expected names go as asr.keywords only for an agent configured with asrKeywords', async () => {
            const names = ['Daiane', ' daiane ', 'Acme', '', 7, 'x'.repeat(80)];
            handle = await openSession(fake, { transcriptionKeywords: names });
            await until(() => fake.received.length === 1, 'the initiation message', 200);
            expect(fake.received[0].conversation_config_override.asr).toBeUndefined(); // ASTERISK agent: not enabled
            handle.session.close();

            configure(fake, { agents: { ASTERISK: { agentId: 'agent_asterisk', asrKeywords: true } } });
            fake.received.length = 0;
            handle = await openSession(fake, { transcriptionKeywords: names });
            await until(() => fake.received.length === 1, 'the initiation message', 200);
            expect(fake.received[0].conversation_config_override.asr).toEqual({ keywords: ['Daiane', 'Acme', 'x'.repeat(50)] });
        });

        test('a call without greeting starts at once with an empty first message and holds nothing', async () => {
            handle = await openSession(fake, { firstMessage: '', instructions: 'x' });

            await until(() => fake.received.length === 1, 'the initiation message', 100);
            expect(fake.received[0].conversation_config_override.agent.first_message).toBe('');

            fake.send(METADATA_PCM16K_IN);
            await until(() => handle.ofType('provider.session.updated').length === 1, 'metadata');
            fake.send(chunk(1));
            await until(() => handle.ofType('audio.output').length === 1, 'audio without any hold');
        });

        test('OpenAI voice names are never forwarded as an ElevenLabs voice', async () => {
            handle = await openSession(fake, { voice: 'cedar' });
            await until(() => fake.received.length === 1, 'the initiation message');

            expect(fake.received[0].conversation_config_override.tts).toBeUndefined();
        });

        test('the conversation starts once, whatever the caller says afterwards', async () => {
            handle = await openSession(fake);
            handle.session.send({ type: 'assistant.text', text: 'Hola' });
            handle.session.send({ type: 'assistant.text', text: 'Otra cosa' });
            await wait(150);

            expect(fake.ofType('conversation_initiation_client_data')).toHaveLength(1);
        });

        test('the agent speaks as soon as it starts, before the caller can play: its audio is held, then delivered in order', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');
            fake.send(METADATA_PCM16K_IN);
            await until(() => handle.ofType('provider.session.updated').length === 1, 'metadata');

            fake.send(chunk(1));
            fake.send(chunk(2, 160, { is_final: true }));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: GREETING } });
            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Aló' } });
            await until(() => handle.ofType('user.transcript.final').length === 1, 'what is not audio goes through');
            await wait(40);

            // Nothing of the greeting yet, so nothing is lost on the way.
            expect(handle.types()).toEqual(['provider.session.updated', 'user.transcript.final']);

            handle.session.send({ type: 'assistant.text', text: GREETING });

            expect(handle.types()).toEqual([
                'provider.session.updated', 'user.transcript.final',
                'response.created', 'audio.output', 'audio.output', 'audio.done', 'response.done', 'assistant.transcript.final'
            ]);
            expect(handle.ofType('response.created')[0].responseId).toBe('el_resp_1');

            // From then on, everything is live.
            fake.send(chunk(3));
            await until(() => handle.ofType('response.created').length === 2, 'live audio');
        });

        test('if the caller never asks for the greeting, what was held is delivered after the hold time', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');
            fake.send(METADATA_PCM16K_IN);
            fake.send(chunk(1));
            fake.send(chunk(2, 160, { is_final: true }));
            await wait(100);
            expect(handle.ofType('audio.output')).toHaveLength(0);

            await until(() => handle.ofType('audio.output').length === 2, 'release by timeout', 800);
        });
    });

    describe('audio', () => {
        test('the PBX audio is converted to what the agent wants; nothing goes out before it is known', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');

            const ulaw = pcm16ToUlaw(Int16Array.from({ length: 160 }, (_, i) => Math.round(8000 * Math.sin(i / 5))));

            handle.session.send({ type: 'audio.input', audio: ulaw.toString('base64') });
            await wait(40);
            expect(fake.ofType(undefined)).toHaveLength(0);

            fake.send(METADATA_PCM16K_IN);
            await until(() => handle.ofType('provider.session.updated').length === 1, 'metadata');
            handle.session.send({ type: 'audio.input', audio: ulaw.toString('base64') });
            await until(() => fake.received.some((m) => m.user_audio_chunk), 'the audio chunk');

            const sent = Buffer.from(fake.received.find((m) => m.user_audio_chunk).user_audio_chunk, 'base64');

            // 160 ulaw bytes at 8 kHz -> 320 pcm samples at 16 kHz -> 640 bytes.
            expect(sent.length).toBeGreaterThanOrEqual(636);
            expect(sent.length).toBeLessThanOrEqual(640);
        });

        test('when the agent already wants the format of the caller, the audio passes untouched', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');
            fake.send({
                type: 'conversation_initiation_metadata',
                conversation_initiation_metadata_event: { user_input_audio_format: 'ulaw_8000', agent_output_audio_format: 'ulaw_8000' }
            });
            await until(() => handle.ofType('provider.session.updated').length === 1, 'metadata');

            const audio = Buffer.from([1, 2, 3, 4]).toString('base64');

            handle.session.send({ type: 'audio.input', audio });
            await until(() => fake.received.some((m) => m.user_audio_chunk), 'the audio chunk');

            expect(fake.received.find((m) => m.user_audio_chunk).user_audio_chunk).toBe(audio);
        });

        test('an agent format the adapter cannot convert is reported and the session closes', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');
            fake.send({
                type: 'conversation_initiation_metadata',
                conversation_initiation_metadata_event: { user_input_audio_format: 'mp3_44100', agent_output_audio_format: 'ulaw_8000' }
            });

            await until(() => handle.ofType('error').length === 1, 'the error');
            expect(handle.ofType('error')[0].message).toMatch(/not supported/);
        });

        test('the agent audio reaches the caller in its format, grouped in a response with an id', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(chunk(1));
            fake.send(chunk(2, 160, { is_final: true }));
            await until(() => handle.ofType('audio.done').length === 1, 'audio.done');

            expect(handle.types()).toEqual([
                'provider.session.updated', 'response.created', 'audio.output', 'audio.output', 'audio.done', 'response.done'
            ]);

            const [first] = handle.ofType('audio.output');

            expect(first).toEqual(expect.objectContaining({
                responseId: 'el_resp_1', itemId: 'el_resp_1', format: 'g711_ulaw', sampleRate: 8000
            }));
            expect(Buffer.from(first.audio, 'base64')).toEqual(Buffer.alloc(160, 0xff));
            expect(handle.ofType('audio.done')[0].responseId).toBe('el_resp_1');
            expect(handle.ofType('response.done')[0]).toEqual(expect.objectContaining({ responseId: 'el_resp_1', status: 'completed' }));
        });

        test('PCM from the agent is converted to the ulaw the PBX plays', async () => {
            handle = await openSession(fake);
            await until(() => fake.received.length === 1, 'initiation');
            fake.send({
                type: 'conversation_initiation_metadata',
                conversation_initiation_metadata_event: { user_input_audio_format: 'ulaw_8000', agent_output_audio_format: 'pcm_16000' }
            });
            await until(() => handle.ofType('provider.session.updated').length === 1, 'metadata');

            const pcm = Buffer.alloc(640);

            for (let i = 0; i < 320; i += 1) {
                pcm.writeInt16LE(Math.round(9000 * Math.sin(i / 4)), i * 2);
            }

            fake.send({ type: 'audio', audio_event: { audio_base_64: pcm.toString('base64'), event_id: 1 } });
            await until(() => handle.ofType('audio.output').length === 1, 'audio.output');

            const out = Buffer.from(handle.ofType('audio.output')[0].audio, 'base64');

            expect(out.length).toBe(160);
            expect(Math.max(...Array.from(ulawToPcm16(out)).map(Math.abs))).toBeGreaterThan(5000);
        });

        test('a response ends on its own when the audio stops and its text is complete', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(chunk(1));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: 'Hola.' } });
            await until(() => handle.ofType('audio.done').length === 1, 'audio.done by idle');
        });

        test('a response whose text never arrives still ends, later', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(chunk(1));
            await wait(60);
            expect(handle.ofType('audio.done')).toHaveLength(0);
            await until(() => handle.ofType('audio.done').length === 1, 'audio.done by max idle');
        });

        test('agent_response_complete ends the response; the next audio is a new one', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(chunk(1));
            fake.send({ type: 'agent_response_complete', agent_response_complete_event: { event_id: 2 } });
            await until(() => handle.ofType('audio.done').length === 1, 'first audio.done');
            fake.send(chunk(3));
            await until(() => handle.ofType('response.created').length === 2, 'second response');

            expect(handle.ofType('response.created').map((e) => e.responseId)).toEqual(['el_resp_1', 'el_resp_2']);
        });
    });

    describe('transcripts, interruptions and keepalive', () => {
        test('what the customer and the agent said reaches the caller', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: '¿Cuánto debo?' } });
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: 'Debe 72 reales.' } });
            await until(() => handle.ofType('assistant.transcript.final').length === 1, 'transcripts');

            expect(handle.ofType('user.transcript.final')[0].text).toBe('¿Cuánto debo?');
            expect(handle.ofType('assistant.transcript.final')[0].text).toBe('Debe 72 reales.');
        });

        test('an interruption becomes speech.started, closes the response and drops its stale audio', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(chunk(1));
            await until(() => handle.ofType('audio.output').length === 1, 'audio');
            fake.send({ type: 'interruption', interruption_event: { event_id: 5 } });
            await until(() => handle.ofType('speech.started').length === 1, 'speech.started');

            expect(handle.ofType('response.done')[0].status).toBe('cancelled');

            fake.send(chunk(4)); // belongs to the interrupted response
            fake.send(chunk(6)); // the answer to the interruption
            await until(() => handle.ofType('response.created').length === 2, 'new response');

            expect(handle.ofType('audio.output')).toHaveLength(2);
            expect(handle.ofType('response.created')[1].responseId).toBe('el_resp_2');
        });

        test('every ping is answered with its pong after the delay it asked for', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            const sentAt = Date.now();

            fake.send({ type: 'ping', ping_event: { event_id: 7, ping_ms: 60 } });
            await until(() => fake.ofType('pong').length === 1, 'the pong');

            expect(fake.ofType('pong')[0]).toEqual({ type: 'pong', event_id: 7 });
            expect(Date.now() - sentAt).toBeGreaterThanOrEqual(50);
        });

        test('an error of ElevenLabs reaches the caller', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'client_error', error_event: { code: 1008, message: 'quota exceeded' } });
            await until(() => handle.ofType('error').length === 1, 'the error');

            expect(handle.ofType('error')[0].message).toBe('quota exceeded');
        });

        test('events that carry nothing for the caller are not forwarded', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);
            fake.send({ type: 'vad_score', vad_score_event: { vad_score: 0.9 } });
            fake.send({ type: 'context_usage', context_usage_event: {} });
            await wait(40);

            expect(handle.types()).toEqual(['provider.session.updated']);
        });
    });

    describe('closing the call (end_conversation)', () => {
        const endCall = (extra = {}) => ({
            type: 'client_tool_call',
            client_tool_call: {
                tool_name: 'end_conversation',
                tool_call_id: 'tc_1',
                expects_response: true,
                parameters: { reason: 'OBJECTIVE_COMPLETED', farewellMessage: 'Gracias, que tenga un buen día.', ...extra }
            }
        });

        /** What AI Voice Gateway does on conversation.action: asks for the farewell. */
        const callerAsksFarewell = (h) => h.session.send({ type: 'assistant.text', text: 'Gracias, que tenga un buen día.' });

        test('the caller learns about it with the exact arguments, and the tool gets an answer', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');

            expect(handle.ofType('conversation.action')[0]).toEqual({
                type: 'conversation.action',
                action: {
                    name: 'end_conversation',
                    callId: 'tc_1',
                    itemId: 'tc_1',
                    arguments: { reason: 'OBJECTIVE_COMPLETED', farewellMessage: 'Gracias, que tenga un buen día.' }
                },
                provider: 'elevenlabs'
            });

            await until(() => fake.ofType('client_tool_result').length === 1, 'the tool result');
            expect(fake.ofType('client_tool_result')[0]).toEqual(expect.objectContaining({ tool_call_id: 'tc_1', is_error: false }));
        });

        test('agent silent: the farewell the agent wrote is spoken by us, with the voice of the agent', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí, confirmo' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);

            await until(() => handle.ofType('audio.done').length === 1, 'farewell audio.done');

            // the agent is not asked to say anything and the tool just gets an ok
            expect(fake.ofType('client_tool_result')[0].result).toBe('ok');
            expect(fake.ofType('user_message')).toHaveLength(0);

            // the voice is the agent's, the text the farewell, the format the caller plays
            const [voiceLookup, speech] = rest.requests;

            expect(voiceLookup.url).toBe('/v1/convai/agents/agent_asterisk');
            expect(voiceLookup.headers['xi-api-key']).toBe('test-key');
            expect(speech.url).toBe(`/v1/text-to-speech/${rest.voiceId}?output_format=ulaw_8000`);
            expect(speech.body).toEqual({ text: 'Gracias, que tenga un buen día.', model_id: 'eleven_flash_v2_5', language_code: undefined });

            // what the caller receives: the marker response, with audio, then done
            const afterAction = handle.events.slice(handle.events.indexOf(handle.ofType('conversation.action')[0]) + 1);

            expect(afterAction.map((e) => e.type)).toEqual([
                'response.created', 'audio.output', 'assistant.transcript.final', 'audio.done', 'response.done'
            ]);
            expect(afterAction.filter((e) => e.responseId).every((e) => e.responseId === 'el_farewell')).toBe(true);
            expect(Buffer.from(afterAction[1].audio, 'base64').length).toBe(rest.ttsBytes);
        });

        test('the status line the agent improvises after the tool call never reaches the caller', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'No quiero pagar' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);

            // ElevenLabs: "Tool called successfully" -> the model narrates.
            fake.send(chunk(40));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: 'La llamada ha finalizado correctamente. El cliente rechazó el pago.' } });
            fake.send(chunk(41, 160, { is_final: true }));
            await until(() => handle.ofType('audio.done').length === 1, 'farewell done');
            await wait(150);

            expect(handle.ofType('response.created').map((e) => e.responseId)).toEqual(['el_farewell']);
            expect(handle.ofType('audio.done').map((e) => e.responseId)).toEqual(['el_farewell']);
            expect(handle.ofType('audio.output').every((e) => e.responseId === 'el_farewell')).toBe(true);
            // never heard, so never recorded as said: only the farewell is in the transcript
            expect(handle.ofType('assistant.transcript.final').map((e) => e.text)).toEqual(['Gracias, que tenga un buen día.']);
        });

        test('the farewell without a message of the agent is a default one in the language of the call', async () => {
            handle = await openSession(fake, { transcriptionLanguage: 'pt' });
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sim' } });
            fake.send(endCall({ farewellMessage: '' }));
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 1, 'done');

            expect(rest.requests[1].body.text).toBe('Muito obrigado pelo seu tempo. Tenha um bom dia.');
            expect(rest.requests[1].body.language_code).toBe('pt');
        });

        test('a voice id asked by the caller is used and the agent is not queried', async () => {
            handle = await openSession(fake, { voice: 'abcdefghij1234567890' });
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 1, 'done');

            expect(rest.requests).toHaveLength(1);
            expect(rest.requests[0].url).toContain('/v1/text-to-speech/abcdefghij1234567890');
        });

        test('PCM caller (WhatsApp): the farewell is asked in the rate the caller plays', async () => {
            handle = await openSession(fake, { inputAudioFormat: 'pcm16', outputAudioFormat: 'pcm16', channel: 'WHATSAPP' });
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 1, 'done');

            expect(rest.requests[1].url).toContain('output_format=pcm_24000');
            expect(rest.requests[0].url).toBe('/v1/convai/agents/agent_whatsapp');
        });

        test('text-to-speech down: the call still ends, in silence, never with a narration', async () => {
            rest.fail = true;
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 1, 'done');

            expect(handle.ofType('audio.output')).toHaveLength(0);
            expect(handle.ofType('audio.done')[0].responseId).toBe('el_farewell');
            expect(fake.ofType('user_message')).toHaveLength(0);
        });

        test('text-to-speech slower than the deadline: the call is let go at the deadline and late audio is not played', async () => {
            rest.delayMs = 900;
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 1, 'deadline', 1200);
            await wait(700);

            expect(handle.ofType('audio.output')).toHaveLength(0);
            expect(handle.ofType('audio.done')).toHaveLength(1);
        });

        test('agent that said its closing before the tool call: that closing is the farewell, no second one', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí, sí' } });
            fake.send(chunk(1));
            fake.send(chunk(2));
            fake.send(chunk(3));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);

            await until(() => fake.ofType('client_tool_result').length === 1, 'tool result');
            expect(fake.ofType('client_tool_result')[0].result).toBe('ok');

            // The caller waits for "the farewell response": it is the closing being played.
            await until(() => handle.ofType('response.created').some((e) => e.responseId === 'el_farewell'), 'farewell marker');
            expect(handle.ofType('audio.done').map((e) => e.responseId)).not.toContain('el_farewell');

            await until(() => handle.ofType('audio.done').some((e) => e.responseId === 'el_farewell'), 'farewell done', 800);
            await wait(200);

            expect(fake.ofType('user_message')).toHaveLength(0);
            expect(handle.ofType('response.created').map((e) => e.responseId)).toEqual(['el_resp_1', 'el_farewell']);
            // the real audio ended before the farewell was declared over
            const order = handle.events.filter((e) => e.type === 'audio.done').map((e) => e.responseId);

            expect(order).toEqual(['el_resp_1', 'el_farewell']);
        });

        test('agent that said its closing: what it says afterwards is dropped and nothing is synthesized', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí, sí' } });
            fake.send(chunk(1));
            fake.send(chunk(2));
            fake.send(chunk(3, 160, { is_final: true }));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            fake.send(chunk(50));
            fake.send(chunk(51, 160, { is_final: true }));
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').some((e) => e.responseId === 'el_farewell'), 'done');
            await wait(100);

            expect(handle.ofType('response.created').map((e) => e.responseId)).toEqual(['el_resp_1', 'el_farewell']);
            expect(rest.requests).toHaveLength(0);
        });

        test('closing already played in full: the farewell is declared over at once', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(chunk(1));
            fake.send(chunk(2));
            fake.send(chunk(3, 160, { is_final: true }));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            await until(() => handle.ofType('audio.done').length === 1, 'closing played');
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);

            await until(() => handle.ofType('audio.done').length === 2, 'marker done');
            expect(handle.ofType('audio.done')[1].responseId).toBe('el_farewell');
        });

        test('an older question of the agent is NOT taken for a closing (the call would end in silence)', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            // The agent asks, finishes speaking, the customer answers, the agent only calls the tool.
            fake.send(chunk(1));
            fake.send(chunk(2));
            fake.send(chunk(3, 160, { is_final: true }));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: '¿Confirmamos las tres cuotas de veinticuatro reales con veinte centavos cada una?' } });
            await until(() => handle.ofType('audio.done').length === 1, 'question played');
            await wait(20);
            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí, lo confirmamos' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').length === 2, 'farewell done');

            // the old question is not the farewell: it is spoken by us
            expect(handle.ofType('audio.output').some((e) => e.responseId === 'el_farewell')).toBe(true);
            expect(rest.requests.some((r) => r.url.startsWith('/v1/text-to-speech/'))).toBe(true);
        });

        test('the caller never asks for the farewell: the call is let go at the deadline, not in an endless wait', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');

            await until(() => handle.ofType('audio.done').length === 1, 'deadline release', 1200);

            expect(handle.ofType('audio.done')[0].responseId).toBe('el_farewell');
            expect(handle.ofType('response.created').map((e) => e.responseId)).toEqual(['el_farewell']);
        });

        test('a second end_conversation changes nothing', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(endCall());
            fake.send(endCall({ farewellMessage: 'otra' }));
            await until(() => fake.ofType('client_tool_result').length >= 1, 'the result');
            await wait(60);

            // the conversation with ElevenLabs is left after the first one: the second changes nothing
            expect(handle.ofType('conversation.action')).toHaveLength(1);
            expect(handle.ofType('error')).toHaveLength(0);
        });

        test('the ElevenLabs conversation is left once the agent has nothing more to say (its model loops while it stays open)', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);
            const closes = [];
            handle.session.on('close', (c) => closes.push(c));

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'No, gracias' } });
            fake.send(chunk(7));
            fake.send(chunk(8));
            fake.send(chunk(9, 160, { is_final: true }));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            await until(() => handle.ofType('audio.done').length === 1, 'closing audio done');
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');

            // the tool is answered, then the conversation with ElevenLabs is closed normally
            await until(() => fake.closed, 'ElevenLabs connection closed', 800);
            expect(fake.ofType('client_tool_result')).toHaveLength(1);
            // not an error, and the caller's session is still open (its farewell is pending)
            expect(handle.ofType('error')).toHaveLength(0);
            expect(closes).toHaveLength(0);
            expect(handle.usages.length).toBeGreaterThanOrEqual(1); // minutes stop counting here

            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').some((e) => e.responseId === 'el_farewell'), 'farewell done');
        });

        test('a closing still playing keeps the conversation open until it is over; then it is left', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'No, gracias' } });
            fake.send(chunk(7));
            fake.send(chunk(8));
            fake.send(chunk(9));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');

            expect(fake.closed).toBe(false);
            await until(() => fake.closed, 'left once the closing was over', 800);
        });

        test('with no closing of the agent the farewell is ours and the conversation is left at once', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'No quiero pagar' } });
            fake.send(endCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            await until(() => fake.closed, 'left at once', 800);
            callerAsksFarewell(handle);
            await until(() => handle.ofType('audio.done').some((e) => e.responseId === 'el_farewell'), 'farewell done');
            expect(handle.ofType('audio.output').length).toBeGreaterThan(0);
            expect(handle.ofType('error')).toHaveLength(0);
        });
    });

    describe('tools of the call (anything but end_conversation)', () => {
        const toolCall = (id = 'tc_7', extra = {}) => ({
            type: 'client_tool_call',
            client_tool_call: {
                tool_name: 'create_arrangement',
                tool_call_id: id,
                expects_response: true,
                parameters: { arrangementPaymentOptionId: '9002', firstInstallmentDueDate: '2026-11-16' },
                ...extra
            }
        });

        test('the call goes to the caller as a conversation.action and the agent waits for the result', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(toolCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');

            expect(handle.ofType('conversation.action')[0]).toEqual({
                type: 'conversation.action',
                action: {
                    name: 'create_arrangement',
                    callId: 'tc_7',
                    itemId: 'tc_7',
                    arguments: { arrangementPaymentOptionId: '9002', firstInstallmentDueDate: '2026-11-16' }
                },
                provider: 'elevenlabs'
            });

            await wait(50);
            expect(fake.ofType('client_tool_result')).toHaveLength(0);
        });

        test('the result of the caller reaches the agent as the result of that tool call', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(toolCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');

            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: '{"arrangementId":"ARR-1"}', isError: false });
            await until(() => fake.ofType('client_tool_result').length === 1, 'the tool result');

            expect(fake.ofType('client_tool_result')[0]).toEqual({
                type: 'client_tool_result',
                tool_call_id: 'tc_7',
                result: '{"arrangementId":"ARR-1"}',
                is_error: false
            });
        });

        test('a failed action is told to the agent as an error', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(toolCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');

            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: '{"error":"x"}', isError: true });
            await until(() => fake.ofType('client_tool_result').length === 1, 'the tool result');

            expect(fake.ofType('client_tool_result')[0]).toEqual(expect.objectContaining({ tool_call_id: 'tc_7', is_error: true, error_type: 'external_client' }));
        });

        test('an object result is sent as JSON text', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(toolCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');

            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: { ok: true }, isError: false });
            await until(() => fake.ofType('client_tool_result').length === 1, 'the tool result');

            expect(fake.ofType('client_tool_result')[0].result).toBe('{"ok":true}');
        });

        test('a result nobody waits for (unknown call, or answered twice) is ignored', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            handle.session.send({ type: 'tool.result', callId: 'nope', result: 'x', isError: false });

            fake.send(toolCall());
            await until(() => handle.ofType('conversation.action').length === 1, 'conversation.action');
            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: 'one', isError: false });
            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: 'two', isError: false });

            await wait(60);
            expect(fake.ofType('client_tool_result')).toHaveLength(1);
            expect(fake.ofType('client_tool_result')[0].result).toBe('one');
        });

        test('a call the caller never answers is failed after the timeout, so the agent never waits for ever', async () => {
            configure(fake, { apiUrl: rest.url, toolResultTimeoutMs: 120 });
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send(toolCall());
            await until(() => fake.ofType('client_tool_result').length === 1, 'the timeout result', 1000);

            expect(fake.ofType('client_tool_result')[0]).toEqual(expect.objectContaining({ tool_call_id: 'tc_7', is_error: true }));

            // a late result changes nothing
            handle.session.send({ type: 'tool.result', callId: 'tc_7', result: 'late', isError: false });
            await wait(50);
            expect(fake.ofType('client_tool_result')).toHaveLength(1);
        });

        test('while the call is closing nothing new is started (the agent is still speaking its closing)', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send(chunk(1));
            fake.send(chunk(2));
            fake.send(chunk(3));
            fake.send({ type: 'agent_response', agent_response_event: { agent_response: spokenAgentText } });
            fake.send({
                type: 'client_tool_call',
                client_tool_call: { tool_name: 'end_conversation', tool_call_id: 'tc_1', parameters: { farewellMessage: 'Adiós' } }
            });
            await until(() => handle.ofType('conversation.action').length === 1, 'end action');

            fake.send(toolCall('tc_8'));
            await until(() => fake.ofType('client_tool_result').some((m) => m.tool_call_id === 'tc_8'), 'refusal');

            expect(fake.ofType('client_tool_result').find((m) => m.tool_call_id === 'tc_8').is_error).toBe(true);
            expect(handle.ofType('conversation.action')).toHaveLength(1);
        });

        test('a tool call that was already in flight when the conversation was left is not executed', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);

            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'No quiero pagar' } });
            fake.send({
                type: 'client_tool_call',
                client_tool_call: { tool_name: 'end_conversation', tool_call_id: 'tc_1', parameters: { farewellMessage: 'Adiós' } }
            });
            fake.send(toolCall('tc_9'));
            await until(() => handle.ofType('conversation.action').length >= 1, 'end action');
            await wait(80);

            expect(handle.ofType('conversation.action').map((e) => e.action.name)).toEqual(['end_conversation']);
        });
    });

    describe('lifecycle', () => {
        test('closing the session stops every timer: nothing is sent afterwards', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);
            fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí' } });
            fake.send({
                type: 'client_tool_call',
                client_tool_call: { tool_name: 'end_conversation', tool_call_id: 'tc_1', parameters: { farewellMessage: 'Adiós' } }
            });
            await until(() => handle.ofType('conversation.action').length === 1, 'action');

            const before = handle.events.length;

            handle.session.close();
            await wait(500);

            expect(handle.events.length).toBe(before);
            expect(fake.ofType('user_message')).toHaveLength(0);
        });

        test('the client events that have no meaning here are ignored', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);
            const before = fake.received.length;

            for (const type of ['audio.commit', 'audio.clear', 'response.cancel', 'conversation.item.truncate', 'response.create']) {
                expect(() => handle.session.send({ type })).not.toThrow();
            }

            await wait(30);
            expect(fake.received.length).toBe(before);
        });
    });
    describe('gateway contract (IRealtimeSession)', () => {
        test('invalid or unsupported client events throw (the transport answers with an error)', async () => {
            handle = await openSession(fake);
            expect(() => handle.session.send({ type: 'audio.input' })).toThrow(/audio/);
            expect(() => handle.session.send({ type: 'assistant.text', text: ' ' })).toThrow(/text/);
            expect(() => handle.session.send({ type: 'tool.result' })).toThrow(/callId/);
            expect(() => handle.session.send({ type: 'nope' })).toThrow(/Unsupported/);
            expect(handle.session.bufferedAmount).toBe(0);
        });

        test('tool.result accepts `output` too (the canonical field of the OpenAI path)', async () => {
            handle = await openSession(fake);
            await startConversation(fake, handle);
            fake.send({ type: 'client_tool_call', client_tool_call: { tool_name: 'lookup', tool_call_id: 'tc_9', parameters: {} } });
            await until(() => handle.ofType('conversation.action').length === 1, 'action');
            handle.session.send({ type: 'tool.result', callId: 'tc_9', output: { found: 1 } });
            await until(() => fake.ofType('client_tool_result').length === 1, 'result');
            expect(fake.ofType('client_tool_result')[0]).toEqual({ type: 'client_tool_result', tool_call_id: 'tc_9', result: '{"found":1}', is_error: false });
        });

        test('usage: minutes of conversation (no tokens) at the end, once', async () => {
            handle = await openSession(fake);
            await wait(120);
            handle.session.close();
            handle.session.close();
            await wait(30);
            expect(handle.usages).toHaveLength(1);
            const { usage, responseId } = handle.usages[0];
            expect(responseId).toBe('el_usage_1');
            expect(usage).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 });
            expect(usage.audioDurationSeconds).toBeGreaterThanOrEqual(0.1);
            expect(usage.audioDurationSeconds).toBeLessThan(2);
            handle = null;
        });

        test('usage: reported every usageIntervalMs, and the rest when ElevenLabs ends the call', async () => {
            configure(fake, { apiUrl: rest.url, usageIntervalMs: 60 });
            handle = await openSession(fake);
            await until(() => handle.usages.length >= 2, 'periodic usage');
            const closed = new Promise((r) => handle.session.once('close', r));
            fake.socket.close(1000, 'done');
            await closed;
            const n = handle.usages.length;
            await wait(150);
            expect(handle.usages.length).toBe(n);
            const total = handle.usages.reduce((a, u) => a + u.usage.audioDurationSeconds, 0);
            expect(total).toBeGreaterThan(0.1);
            expect(handle.ofType('error')).toHaveLength(0);
            handle = null;
        });
    });
});
