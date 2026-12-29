// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// the turn-taking of OpenAiRealtimeSession
// against a fake provider socket — several tool calls in one turn, end_conversation, interruptions.
const { EventEmitter } = require('events');
const { OpenAiRealtimeSession } = require('./OpenAiRealtimeSession');

function fakeSession(options = {}) {
    const sent = [];
    const ws = Object.assign(new EventEmitter(), { readyState: 1, send: (x) => sent.push(JSON.parse(x)), close: () => {} });
    const s = new OpenAiRealtimeSession(ws, { toolResultTimeoutMs: 1000, ...options });
    const events = [];
    s.on('event', e => events.push(e));
    return { s, sent, events, provider: (ev) => ws.emit('message', JSON.stringify(ev)) };
}
const call = (name, id, args = '{}') => ({ type: 'function_call', name, call_id: id, id: `item-${id}`, arguments: args });
const tick = () => new Promise(r => setImmediate(r));

describe('Tools de la llamada (OpenAI)', () => {
    test('Tools de la llamada: with several calls in one turn the next response waits for every result', async () => {
        const { s, sent, events, provider } = fakeSession();
        provider({ type: 'response.created', response: { id: 'r1' } });
        provider({ type: 'response.done', response: { id: 'r1', output: [call('crm__get', 'c1', '{"id":7}'), call('crm__note', 'c2')] } });
        expect(events.filter(e => e.type === 'conversation.action').map(e => e.action)).toEqual([
            { name: 'crm__get', callId: 'c1', itemId: 'item-c1', arguments: { id: 7 } },
            { name: 'crm__note', callId: 'c2', itemId: 'item-c2', arguments: {} },
        ]);
        expect(events.find(e => e.type === 'response.done')).toMatchObject({ hasFunctionCalls: true, functionCallCount: 2 });

        s.send({ type: 'tool.result', callId: 'c2', result: 'noted' });
        expect(sent).toEqual([{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c2', output: 'noted' } }]); // c1 still pending: no response yet
        s.send({ type: 'response.create' }); // the client asking does not jump the queue
        expect(sent).toHaveLength(1);

        s.send({ type: 'tool.result', callId: 'c1', output: { name: 'Ana' } });
        expect(sent.slice(1)).toEqual([
            { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: '{"name":"Ana"}' } },
            { type: 'response.create' },
        ]);
        await tick();
        expect(sent.filter(e => e.type === 'response.create')).toHaveLength(1); // exactly one response, not one per result
        s.close();
    });

    test('Tools de la llamada: respond:false delivers the result without asking for a response; a malformed arguments string reaches the client marked, not thrown', () => {
        const { s, sent, events, provider } = fakeSession();
        provider({ type: 'response.done', response: { id: 'r1', output: [call('crm__get', 'c1', '{bad json')] } });
        expect(events.find(e => e.type === 'conversation.action').action.arguments).toEqual({ _parseError: true, _rawArguments: '{bad json' });
        s.send({ type: 'tool.result', callId: 'c1', result: 'x', respond: false });
        expect(sent.map(e => e.type)).toEqual(['conversation.item.create']);
        s.send({ type: 'response.create' });
        expect(sent.map(e => e.type)).toEqual(['conversation.item.create', 'response.create']);
        s.close();
    });
});

describe('end_conversation (OpenAI)', () => {
    test('end_conversation (OpenAI): the client learns it, but no result is awaited — the farewell response goes at once and no timeout fires', async () => {
        const { s, sent, events, provider } = fakeSession({ toolResultTimeoutMs: 30 });
        provider({ type: 'response.created', response: { id: 'r1' } });
        provider({ type: 'response.done', response: { id: 'r1', output: [call('end_conversation', 'e1', '{"reason":"paid"}')] } });
        expect(events.find(e => e.type === 'conversation.action').action).toMatchObject({ name: 'end_conversation', callId: 'e1', arguments: { reason: 'paid' } });
        s.send({ type: 'assistant.text', text: 'Gracias, adiós.', language: 'Spanish' });
        expect(sent).toEqual([{ type: 'response.create', response: { output_modalities: ['audio'], instructions: expect.stringContaining('"Gracias, adiós."') } }]);
        await new Promise(r => setTimeout(r, 60));
        expect(events.some(e => e.code === 'TOOL_RESULT_TIMEOUT')).toBe(false);
        expect(sent).toHaveLength(1); // no UNKNOWN output for end_conversation
        s.close();
    });
});

describe('Interrupciones (OpenAI)', () => {
    test('Interrupciones: the caller speaking over the agent → speech.started; cancel and truncate reach the provider as the API expects', () => {
        const { s, sent, events, provider } = fakeSession();
        provider({ type: 'response.created', response: { id: 'r1' } });
        provider({ type: 'response.output_audio.delta', delta: 'AAAA', response_id: 'r1', item_id: 'i1' });
        provider({ type: 'input_audio_buffer.speech_started', audio_start_ms: 1520, item_id: 'u1' });
        expect(events.find(e => e.type === 'speech.started')).toEqual({ type: 'speech.started', audioStartMs: 1520, itemId: 'u1' });

        s.send({ type: 'response.cancel' });
        s.send({ type: 'conversation.item.truncate', itemId: 'i1', audioEndMs: 830.7 });
        s.send({ type: 'conversation.item.truncate', itemId: 'i1', contentIndex: 1, audioEndMs: -5 });
        expect(sent).toEqual([
            { type: 'response.cancel' },
            { type: 'conversation.item.truncate', item_id: 'i1', content_index: 0, audio_end_ms: 830 },
            { type: 'conversation.item.truncate', item_id: 'i1', content_index: 1, audio_end_ms: 0 },
        ]);
        expect(() => s.send({ type: 'conversation.item.truncate', audioEndMs: 1 })).toThrow(/itemId/);
        expect(() => s.send({ type: 'conversation.item.truncate', itemId: 'i1' })).toThrow(/audioEndMs/);
        s.close();
    });

    test('Interrupciones: a response asked for while another is still being said waits for it (never two at once)', async () => {
        const { s, sent, provider } = fakeSession();
        provider({ type: 'response.created', response: { id: 'r1' } });
        s.send({ type: 'response.create' });
        expect(sent).toEqual([]);
        provider({ type: 'response.done', response: { id: 'r1', status: 'cancelled', output: [] } });
        expect(sent).toEqual([]); // not inside the provider's event
        await tick();
        expect(sent).toEqual([{ type: 'response.create' }]);
        s.close();
    });
});
