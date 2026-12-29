// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Realtime P3 gaps against ai-gateway.
const { EventEmitter } = require('events');
const { OpenAiRealtimeSession } = require('../../output/llm/realtime/OpenAiRealtimeSession');
const RealtimeService = require('../../../application/core/realtime/RealtimeService');

function fakeSession(options = {}) {
    const sent = [];
    const ws = Object.assign(new EventEmitter(), { readyState: 1, send: (x) => sent.push(JSON.parse(x)) });
    const s = new OpenAiRealtimeSession(ws, { toolResultTimeoutMs: 1000, ...options });
    const events = [];
    s.on('event', e => events.push(e));
    return { s, ws, sent, events, provider: (ev) => ws.emit('message', JSON.stringify(ev)) };
}

describe('session.update (#27)', () => {
    test('instructions, client tools and modalities go to the provider as one session.update', () => {
        const { s, sent } = fakeSession();
        s.send({ type: 'session.update', instructions: 'Pausa: espera al cliente', tools: [{ name: 'resume', inputSchema: { type: 'object', properties: {} } }], outputModalities: ['text'] });
        expect(sent[0]).toEqual({ type: 'session.update', session: { type: 'realtime', instructions: 'Pausa: espera al cliente', tools: [{ type: 'function', name: 'resume', description: undefined, parameters: { type: 'object', properties: {} } }], tool_choice: 'auto', output_modalities: ['text'] } });
        expect(() => s.send({ type: 'session.update' })).toThrow(/needs/);
        s.close();
    });

    test('the service checks new instructions first (Secure Data / guardrails), keeps gateway tools and refuses mcpTools', async () => {
        const session = Object.assign(new EventEmitter(), { send: jest.fn(), close: jest.fn() });
        const pipeline = {
            openRealtime: async () => ({ session, turn: async () => ({}) }),
            checkRealtimeInstructions: jest.fn(async (text) => { if (text.includes('4111')) throw Object.assign(new Error('blocked'), { httpStatus: 400, code: 'SECURE_DATA_BLOCKED' }); }),
        };
        const service = new RealtimeService({
            pipeline, resolveModel: async () => ({ id: 'gpt-realtime', adapterId: 'OpenAI', providerModel: 'gpt-realtime', type: 'realtime' }),
            toolCatalog: async () => [{ name: 'debts__pay', description: 'pay', inputSchema: {} }], callTool: async () => ({}),
        });
        const handle = await service.start({ model: 'gpt-realtime', mcpTools: ['debts__*'] }, { origin: { username: 'ana' } }, { onEvent: () => {}, onClose: () => {} });
        await expect(handle.send({ type: 'session.update', instructions: 'tarjeta 4111' })).rejects.toMatchObject({ code: 'SECURE_DATA_BLOCKED' });
        expect(session.send).not.toHaveBeenCalled();
        await handle.send({ type: 'session.update', instructions: 'pausa', tools: [{ name: 'resume' }] });
        expect(session.send).toHaveBeenCalledWith({ type: 'session.update', instructions: 'pausa', tools: [{ name: 'resume' }, expect.objectContaining({ name: 'debts__pay' })] });
        expect(() => handle.send({ type: 'session.update', mcpTools: ['x'] })).toThrow(expect.objectContaining({ code: 'REALTIME_UPDATE_UNSUPPORTED' }));
        handle.close();
    });
});

describe('early tool calls (#27)', () => {
    const item = { type: 'function_call', id: 'it1', name: 'crm__note', call_id: 'c1', arguments: '{"a":1}' };

    test('with earlyToolCalls the action goes at output_item.done, once, and its result is awaited', () => {
        const { s, provider, events, sent } = fakeSession({ earlyToolCalls: true });
        provider({ type: 'response.created', response: { id: 'r1' } });
        provider({ type: 'response.output_item.done', response_id: 'r1', item });
        expect(events.filter(e => e.type === 'conversation.action')).toEqual([expect.objectContaining({ action: { name: 'crm__note', callId: 'c1', itemId: 'it1', arguments: { a: 1 } } })]);
        provider({ type: 'response.done', response: { id: 'r1', output: [item] } });
        expect(events.filter(e => e.type === 'conversation.action')).toHaveLength(1);
        s.send({ type: 'tool.result', callId: 'c1', result: 'ok' });
        expect(sent).toEqual([{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: 'ok' } }, { type: 'response.create' }]);
        s.close();
    });

    test('without it, as before: announced at response.done', () => {
        const { s, provider, events } = fakeSession();
        provider({ type: 'response.output_item.done', response_id: 'r1', item });
        expect(events.filter(e => e.type === 'conversation.action')).toHaveLength(0);
        provider({ type: 'response.done', response: { id: 'r1', output: [item] } });
        expect(events.filter(e => e.type === 'conversation.action')).toHaveLength(1);
        s.close();
    });
});

describe('session defaults and sample rates (#26)', () => {
    test('defaults fill what session.start leaves out; G.711 is 8 kHz', async () => {
        let opened = null;
        const session = Object.assign(new EventEmitter(), { send: () => {}, close: () => {} });
        const service = new RealtimeService({
            pipeline: { openRealtime: async (req) => { opened = req.realtime; return { session, turn: async () => ({}) }; } },
            resolveModel: async () => ({ id: 'gpt-realtime', adapterId: 'OpenAI', providerModel: 'gpt-realtime', type: 'realtime' }),
            config: { sessionDefaults: { voice: 'marin', transcriptionLanguage: 'es', inputAudioFormat: 'g711_ulaw', outputAudioFormat: 'pcm16', outputSampleRate: 16000 } },
        });
        const handle = await service.start({ model: 'gpt-realtime', voice: 'cedar' }, { origin: { username: 'ana' } }, { onEvent: () => {}, onClose: () => {} });
        expect(opened).toMatchObject({ voice: 'cedar', transcriptionLanguage: 'es', inputAudioFormat: 'g711_ulaw', outputSampleRate: 16000 });
        expect(handle).toMatchObject({ expectedInputSampleRate: 8000, expectedOutputSampleRate: 16000, inputAudioFormat: 'g711_ulaw' });
        handle.close();
        expect(() => new RealtimeService({ pipeline: {}, config: { sessionDefaults: { foo: 1 } } })).toThrow(/unknown field/);
    });
});
