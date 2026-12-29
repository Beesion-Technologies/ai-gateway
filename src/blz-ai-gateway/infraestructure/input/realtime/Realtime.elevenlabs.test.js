// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Realtime voice with ElevenLabs end to end: client → AiGatewayRealtimeAdapter →
// RealtimeService → LlmCallPipeline → LlmProvider → ElevenLabsAdapter → a fake ElevenLabs (WebSocket + REST).
const { WebSocket } = require('ws');
const AiGatewayRealtimeAdapter = require('./AiGatewayRealtimeAdapter');
const RealtimeService = require('../../../application/core/realtime/RealtimeService');
const LlmCallPipeline = require('../../../application/core/llm/LlmCallPipeline');
const LlmProvider = require('../../../application/core/LlmProvider');
const OpenAIAdapter = require('../../output/llm/OpenAIAdapter');
const ElevenLabsAdapter = require('../../output/llm/ElevenLabsAdapter');
const CostCalculator = require('../../../application/core/finops/CostCalculator');
const Price = require('../../../application/core/finops/Price');
const { startFakeElevenLabs, startFakeElevenLabsRest, until, wait } = require('../../output/llm/realtime/elevenlabs/testSupport/fakeElevenLabs');

describe('realtime voice with ElevenLabs', () => {
    let fake, rest, adapter, stage, logSpies, client, received;

    const ofType = (type) => received.filter((m) => m.type === type);
    const send = (payload) => client.send(JSON.stringify(payload));

    beforeAll(async () => {
        logSpies = ['log', 'info', 'warn', 'error', 'debug'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        fake = await startFakeElevenLabs();
        rest = await startFakeElevenLabsRest();

        const llmProvider = new LlmProvider();
        llmProvider.register(new OpenAIAdapter());
        llmProvider.register(new ElevenLabsAdapter({
            agents: { ASTERISK: 'agent_asterisk', WHATSAPP: 'agent_whatsapp' },
            price: { audioPerMinute: 0.1 },
            wsUrl: fake.wsUrl, apiUrl: rest.url,
            greetingHoldMs: 300, farewellDeadlineMs: 500, ttsTimeoutMs: 500, audioIdleMs: 40, audioMaxIdleMs: 120,
        }));
        stage = { name: 'probe', calls: [], after: jest.fn(async (ctx) => stage.calls.push({ route: ctx.route, model: ctx.request.llm.model, usage: ctx.response.usage, sessionId: ctx.sessionId })) };
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async (_u, id) => ({ apiKey: `key-of-${id}`, keyId: 'default', keyRef: 'r' }), getApiKey: async (_u, id) => `key-of-${id}` } });
        pipeline.addStage(stage);
        const realtime = new RealtimeService({
            pipeline,
            resolveModel: async (m) => llmProvider.resolveModel(m),
            config: { providers: { openai: 'OpenAI', elevenlabs: 'ElevenLabs' } },
        });
        adapter = new AiGatewayRealtimeAdapter({
            realtime, port: 0, host: '127.0.0.1', pingIntervalMs: 60000,
            authenticationService: { authenticate: async () => ({ valid: true, principal: { preferred_username: 'ivr' } }) },
        });
        await adapter.start();
    });

    afterAll(async () => {
        await adapter.stop();
        await fake.close();
        await rest.close();
        logSpies.forEach(s => s.mockRestore());
    });

    beforeEach(async () => {
        received = [];
        fake.received.length = 0;
        client = new WebSocket(`ws://127.0.0.1:${adapter.port}/ws/realtime-voice`);
        client.on('message', (raw) => received.push(JSON.parse(raw.toString())));
        await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    });

    afterEach(async () => {
        client.close();
        await until(() => adapter._realtime.activeSessions === 0, 'the session to end');
    });

    test('a call: the agent of the channel, the held greeting, audio, a tool, the farewell, and the minutes billed', async () => {
        send({
            type: 'session.start', sessionId: 'call-el', provider: 'elevenlabs', channel: 'WHATSAPP', // no model: the provider's default
            firstMessage: 'Hola, gracias por llamar.', instructions: 'You are Carol.', audioFormat: 'g711_ulaw', language: 'es',
        });
        await until(() => ofType('session.started').length === 1, 'session.started');
        expect(ofType('session.started')[0]).toMatchObject({ sessionId: 'call-el', provider: 'ElevenLabs', model: 'ElevenLabs/agent' });
        expect(fake.url).toBe('/v1/convai/conversation?agent_id=agent_whatsapp');
        expect(fake.headers['xi-api-key']).toBe('key-of-ElevenLabs');
        expect(stage.calls[0]).toMatchObject({ route: 'realtime.session', sessionId: 'call-el' });

        await until(() => fake.ofType('conversation_initiation_client_data').length === 1, 'initiation');
        expect(fake.ofType('conversation_initiation_client_data')[0].conversation_config_override.agent)
            .toEqual({ first_message: 'Hola, gracias por llamar.', prompt: { prompt: 'You are Carol.' }, language: 'es' });

        fake.send({ type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: { conversation_id: 'c1', user_input_audio_format: 'ulaw_8000', agent_output_audio_format: 'ulaw_8000' } });
        fake.send({ type: 'audio', audio_event: { audio_base_64: Buffer.alloc(160, 0xff).toString('base64'), event_id: 1, is_final: true } });
        await wait(60);
        expect(ofType('audio.output')).toHaveLength(0); // held until the caller asks for the greeting

        send({ type: 'assistant.text', text: 'Hola, gracias por llamar.' });
        await until(() => ofType('audio.done').length === 1, 'the held greeting');
        expect(ofType('audio.output')[0]).toMatchObject({ responseId: 'el_resp_1', format: 'g711_ulaw', sampleRate: 8000 });

        send({ type: 'audio.input', audio: Buffer.from([1, 2, 3]).toString('base64') });
        await until(() => fake.received.some((m) => m.user_audio_chunk), 'audio to the agent');

        fake.send({ type: 'client_tool_call', client_tool_call: { tool_name: 'create_arrangement', tool_call_id: 'tc_7', parameters: { option: '9002' } } });
        await until(() => ofType('conversation.action').length === 1, 'the action');
        expect(ofType('conversation.action')[0].action).toEqual({ name: 'create_arrangement', callId: 'tc_7', itemId: 'tc_7', arguments: { option: '9002' } });
        send({ type: 'tool.result', callId: 'tc_7', result: { arrangementId: 'ARR-1' } });
        await until(() => fake.ofType('client_tool_result').length === 1, 'the tool result');
        expect(fake.ofType('client_tool_result')[0]).toMatchObject({ tool_call_id: 'tc_7', result: '{"arrangementId":"ARR-1"}', is_error: false });

        fake.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Sí, confirmo' } });
        fake.send({ type: 'client_tool_call', client_tool_call: { tool_name: 'end_conversation', tool_call_id: 'tc_1', parameters: { farewellMessage: 'Adiós.' } } });
        await until(() => ofType('conversation.action').length === 2, 'end_conversation');
        send({ type: 'assistant.text', text: 'Adiós.' });
        await until(() => ofType('audio.done').some((m) => m.responseId === 'el_farewell'), 'the farewell');
        expect(ofType('audio.output').some((m) => m.responseId === 'el_farewell')).toBe(true);
        expect(rest.requests.some((r) => r.url === '/v1/convai/agents/agent_whatsapp' && r.headers['xi-api-key'] === 'key-of-ElevenLabs')).toBe(true);

        // Hanging up: the minutes of conversation are one realtime.turn usage record, priced per minute.
        client.close();
        await until(() => stage.calls.some((c) => c.route === 'realtime.turn'), 'the turn');
        await until(() => fake.closed, 'the ElevenLabs conversation to close');
        const turn = stage.calls.find((c) => c.route === 'realtime.turn');
        expect(turn).toMatchObject({ sessionId: 'call-el', model: 'agent', usage: { inputTokens: 0, outputTokens: 0 } });
        expect(turn.usage.audioDurationSeconds).toBeGreaterThan(0);
        expect(CostCalculator.costMicroUsd({ audioDurationSeconds: 60 }, Price.normalize({ audioPerMinute: 0.1 }))).toBeCloseTo(100000);
    });

    test('ElevenLabs closing the conversation reaches the caller (error with its reason, provider.closed)', async () => {
        send({ type: 'session.start', provider: 'elevenlabs', model: 'agent-asterisk', audioFormat: 'g711_ulaw' });
        await until(() => ofType('session.started').length === 1, 'session.started');
        expect(fake.url).toBe('/v1/convai/conversation?agent_id=agent_asterisk');
        fake.socket.close(1008, 'quota exceeded');
        await until(() => ofType('provider.closed').length === 1, 'provider.closed');
        expect(ofType('error')[0].message).toMatch(/1008.*quota exceeded/);
    });

    test('an audio format ElevenLabs can not be converted to is refused before connecting', async () => {
        const before = fake.received.length;
        send({ type: 'session.start', provider: 'elevenlabs', model: 'agent', inputAudioFormat: 'opus' });
        await until(() => ofType('error').length === 1, 'the error');
        expect(ofType('error')[0]).toMatchObject({ code: 'REALTIME_AUDIO_FORMAT_UNSUPPORTED', httpStatus: 400 });
        expect(fake.received.length).toBe(before);
    });
});
