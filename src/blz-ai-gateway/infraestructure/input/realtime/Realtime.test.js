// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Realtime voice end to end: client → AiGatewayRealtimeAdapter →
// RealtimeService → LlmCallPipeline → LlmProvider → OpenAIAdapter → a fake OpenAI Realtime server.
const { WebSocketServer, WebSocket } = require('ws');
const AiGatewayRealtimeAdapter = require('./AiGatewayRealtimeAdapter');
const RealtimeService = require('../../../application/core/realtime/RealtimeService');
const LlmCallPipeline = require('../../../application/core/llm/LlmCallPipeline');
const LlmProvider = require('../../../application/core/LlmProvider');
const OpenAIAdapter = require('../../output/llm/OpenAIAdapter');
const { normalizeUsage } = require('../../output/llm/realtime/OpenAiRealtimeSession');
const CostCalculator = require('../../../application/core/finops/CostCalculator');
const Price = require('../../../application/core/finops/Price');

function nextMessage(ws, pred = () => true) {
    return new Promise((resolve) => {
        const on = (raw) => { const m = JSON.parse(raw.toString()); if (pred(m)) { ws.off('message', on); resolve(m); } };
        ws.on('message', on);
    });
}

describe('realtime voice', () => {
    let provider, providerUrl, providerSockets, received, adapter, base, stage, logSpies;

    beforeAll(async () => {
        logSpies = ['log', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        received = [];
        providerSockets = [];
        provider = new WebSocketServer({ port: 0 });
        provider.on('connection', (ws, req) => {
            providerSockets.push({ ws, req });
            ws.on('message', (raw) => received.push(JSON.parse(raw.toString())));
            ws.send(JSON.stringify({ type: 'session.created' }));
        });
        providerUrl = `ws://127.0.0.1:${provider.address().port}`;
        process.env.BLZ_AI_OPENAI_REALTIME_URL = providerUrl;

        const llmProvider = new LlmProvider();
        llmProvider.register(new OpenAIAdapter());
        stage = { name: 'probe', calls: [], reject: false, before: jest.fn(async (ctx) => { if (stage.reject && ctx.route === 'realtime.turn') throw Object.assign(new Error('budget exceeded'), { httpStatus: 402, code: 'BUDGET_EXCEEDED' }); }), after: jest.fn(async (ctx) => stage.calls.push({ route: ctx.route, usage: ctx.response.usage, sessionId: ctx.sessionId })) };
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'sk-test', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'sk-test' } });
        pipeline.addStage(stage);
        const realtime = new RealtimeService({
            pipeline,
            resolveModel: async (m) => (m === 'gpt-realtime' ? { id: m, adapterId: 'OpenAI', providerModel: m, type: 'realtime' } : null),
            config: { maxSessionsPerTenant: 1 },
        });
        adapter = new AiGatewayRealtimeAdapter({
            realtime, port: 0, host: '127.0.0.1', pingIntervalMs: 60000, drainTimeoutMs: 200,
            authenticationService: { authenticate: async (h) => (h['x-api-key'] === 'ok' ? { valid: true, principal: { preferred_username: 'ivr' } } : { valid: false, reason: 'bad key' }) },
        });
        await adapter.start();
        base = `ws://127.0.0.1:${adapter.port}/ws/realtime-voice`;
    });

    afterAll(async () => {
        await adapter.stop();
        await new Promise(r => provider.close(r));
        delete process.env.BLZ_AI_OPENAI_REALTIME_URL;
        logSpies.forEach(s => s.mockRestore());
    });

    const connect = (key = 'ok') => new Promise((resolve, reject) => {
        const ws = new WebSocket(base, { headers: { 'x-api-key': key } });
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
        ws.once('error', reject);
    });

    test('the upgrade is authenticated', async () => {
        await expect(connect('nope')).rejects.toMatchObject({ status: 401 });
    });

    test('a call: session.update, audio both ways, function call as conversation.action, a turn recorded per response', async () => {
        const ws = await connect();
        const started = nextMessage(ws, m => m.type === 'session.started');
        ws.send(JSON.stringify({ type: 'session.start', sessionId: 'call-1', instructions: 'Eres un agente de cobranzas', audioFormat: 'g711_ulaw', voice: 'marin', tools: [{ name: 'end_conversation', description: 'end', inputSchema: { type: 'object', properties: {} } }] }));
        expect(await started).toMatchObject({ sessionId: 'call-1', provider: 'OpenAI', model: 'gpt-realtime', inputAudioFormat: 'g711_ulaw' });
        const { ws: up, req } = providerSockets.at(-1);
        expect(req.url).toBe('/?model=gpt-realtime');
        expect(req.headers.authorization).toBe('Bearer sk-test');
        await new Promise(r => setTimeout(r, 30));
        const update = received.find(e => e.type === 'session.update');
        expect(update.session).toMatchObject({ model: 'gpt-realtime', instructions: 'Eres un agente de cobranzas', audio: { input: { format: { type: 'audio/pcmu' } }, output: { voice: 'marin' } }, tools: [{ type: 'function', name: 'end_conversation' }] });
        expect(stage.calls[0]).toMatchObject({ route: 'realtime.session', sessionId: 'call-1' });

        ws.send(JSON.stringify({ type: 'audio.input', audio: 'AAAA' }));
        await new Promise(r => setTimeout(r, 30));
        expect(received.at(-1)).toEqual({ type: 'input_audio_buffer.append', audio: 'AAAA' });

        const audio = nextMessage(ws, m => m.type === 'audio.output');
        up.send(JSON.stringify({ type: 'response.output_audio.delta', delta: 'BBBB', response_id: 'r1', item_id: 'i1' }));
        expect(await audio).toMatchObject({ audio: 'BBBB', responseId: 'r1', itemId: 'i1' });

        const action = nextMessage(ws, m => m.type === 'conversation.action');
        const done = nextMessage(ws, m => m.type === 'response.done');
        up.send(JSON.stringify({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', name: 'crm__schedule_callback', call_id: 'c1', id: 'i2', arguments: '{"reason":"paid"}' }], usage: { input_tokens: 120, output_tokens: 80, input_token_details: { text_tokens: 20, audio_tokens: 100, cached_tokens: 0 }, output_token_details: { text_tokens: 10, audio_tokens: 70 } } } }));
        expect(await action).toMatchObject({ action: { name: 'crm__schedule_callback', callId: 'c1', arguments: { reason: 'paid' } } });
        expect(await done).toMatchObject({ responseId: 'r1', hasFunctionCalls: true });
        await new Promise(r => setTimeout(r, 30));
        const turn = stage.calls.find(c => c.route === 'realtime.turn');
        expect(turn).toMatchObject({ sessionId: 'call-1', usage: { inputTokens: 20, outputTokens: 10, audioInputTokens: 100, audioOutputTokens: 70 } });

        ws.send(JSON.stringify({ type: 'tool.result', callId: 'c1', output: { ok: true } }));
        await new Promise(r => setTimeout(r, 30));
        expect(received.slice(-2)).toEqual([{ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: '{"ok":true}' } }, { type: 'response.create' }]);

        // Per-tenant (here: per-user) session limit on this replica.
        const ws2 = await connect();
        const refused = nextMessage(ws2, m => m.type === 'error');
        ws2.send(JSON.stringify({ type: 'session.start' }));
        expect(await refused).toMatchObject({ code: 'REALTIME_SESSION_LIMIT', httpStatus: 429 });
        ws2.close();

        // A turn the budget no longer allows ends the call.
        stage.reject = true;
        const err = nextMessage(ws, m => m.type === 'error');
        const closed = new Promise(r => ws.once('close', r));
        up.send(JSON.stringify({ type: 'response.done', response: { id: 'r2', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } }));
        expect(await err).toMatchObject({ code: 'BUDGET_EXCEEDED' });
        await closed;
        stage.reject = false;
        expect(adapter._realtime.activeSessions).toBe(0);
    });

    test('unknown model and events before the start are refused', async () => {
        const ws = await connect();
        const e1 = nextMessage(ws, m => m.type === 'error');
        ws.send(JSON.stringify({ type: 'audio.input', audio: 'x' }));
        expect((await e1).message).toMatch(/not started/);
        const e2 = nextMessage(ws, m => m.type === 'error');
        ws.send(JSON.stringify({ type: 'session.start', model: 'gpt-4o' }));
        expect(await e2).toMatchObject({ code: 'model_not_found' });
        ws.close();
    });

    test('tools run by the gateway: offered to the model, run with the call context, answered to the model', async () => {
        const llmProvider = new LlmProvider();
        llmProvider.register(new OpenAIAdapter());
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'sk-test', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'sk-test' } });
        const callTool = jest.fn(async (name, args, md) => ({ content: [{ type: 'text', text: JSON.stringify({ balance: 300, debtor: md.toolScope.context.debtorId }) }], isError: false }));
        const ended = [];
        const realtime = new RealtimeService({
            pipeline,
            resolveModel: async (m) => (m === 'gpt-realtime' ? { id: m, adapterId: 'OpenAI', providerModel: m, type: 'realtime' } : null),
            toolCatalog: async (patterns) => [{ name: 'debts__get_debt', description: 'Debt of the customer', inputSchema: { type: 'object', properties: {} } }],
            callTool,
            endToolScope: (id) => ended.push(id),
        });
        const a2 = new AiGatewayRealtimeAdapter({ realtime, port: 0, host: '127.0.0.1', pingIntervalMs: 60000, drainTimeoutMs: 200, authenticationService: { authenticate: async () => ({ valid: true, principal: { preferred_username: 'ivr2' } }) } });
        await a2.start();
        const ws = await new Promise((resolve, reject) => { const w = new WebSocket(`ws://127.0.0.1:${a2.port}/ws/realtime-voice`); w.once('open', () => resolve(w)); w.once('error', reject); });
        const started = nextMessage(ws, m => m.type === 'session.started');
        received.length = 0;
        ws.send(JSON.stringify({ type: 'session.start', sessionId: 'call-tools', mcpTools: ['debts__*'], context: { debtorId: 'D9' }, tools: [{ name: 'end_conversation', inputSchema: { type: 'object' } }] }));
        await started;
        const { ws: up } = providerSockets.at(-1);
        await new Promise(r => setTimeout(r, 30));
        expect(received.find(e => e.type === 'session.update').session.tools.map(t => t.name)).toEqual(['end_conversation', 'debts__get_debt']);

        const action = nextMessage(ws, m => m.type === 'conversation.action');
        const executed = nextMessage(ws, m => m.type === 'tool.executed');
        up.send(JSON.stringify({ type: 'response.created', response: { id: 'r1' } }));
        up.send(JSON.stringify({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', name: 'debts__get_debt', call_id: 'c7', id: 'i7', arguments: '{}' }] } }));
        expect(await action).toMatchObject({ executedBy: 'gateway', action: { name: 'debts__get_debt', callId: 'c7' } });
        expect(await executed).toMatchObject({ name: 'debts__get_debt', callId: 'c7', status: 'SUCCESS' });
        expect(callTool.mock.calls[0][2].toolScope).toEqual({ id: 'realtime:call-tools', context: { debtorId: 'D9' } });
        await new Promise(r => setTimeout(r, 30));
        const item = received.find(e => e.type === 'conversation.item.create');
        expect(JSON.parse(item.item.output)).toEqual({ status: 'SUCCESS', result: { balance: 300, debtor: 'D9' } });
        expect(received.at(-1)).toEqual({ type: 'response.create' });

        // A refusal of the tool's policy reaches the model as REJECTED, nothing done.
        callTool.mockRejectedValueOnce(Object.assign(new Error('The amount cannot exceed the debt.'), { httpStatus: 422, code: 'TOOL_POLICY_REJECTED', details: { status: 'REJECTED' } }));
        const rejected = nextMessage(ws, m => m.type === 'tool.executed');
        up.send(JSON.stringify({ type: 'response.done', response: { id: 'r2', status: 'completed', output: [{ type: 'function_call', name: 'debts__get_debt', call_id: 'c8', id: 'i8', arguments: '{}' }] } }));
        expect((await rejected).status).toBe('REJECTED');
        await new Promise(r => setTimeout(r, 30));
        const items = received.filter(e => e.type === 'conversation.item.create');
        expect(JSON.parse(items.at(-1).item.output)).toEqual({ status: 'REJECTED', reason: 'The amount cannot exceed the debt.', nothingWasDone: true });

        ws.close();
        await new Promise(r => setTimeout(r, 50));
        expect(ended).toEqual(['realtime:call-tools']);
        await a2.stop();
    });

    test('a tool the client never answers gets UNKNOWN and the conversation goes on', async () => {
        const { OpenAiRealtimeSession } = require('../../output/llm/realtime/OpenAiRealtimeSession');
        const sent = [];
        const fakeWs = Object.assign(new (require('events').EventEmitter)(), { readyState: 1, send: (x) => sent.push(JSON.parse(x)) });
        const s = new OpenAiRealtimeSession(fakeWs, { toolResultTimeoutMs: 20 });
        const events = [];
        s.on('event', e => events.push(e));
        fakeWs.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r', output: [{ type: 'function_call', name: 'crm__x', call_id: 'k1' }, { type: 'function_call', name: 'end_conversation', call_id: 'k2' }] } }));
        s.send({ type: 'response.create' }); // waits: a tool call is outstanding
        expect(sent).toEqual([]);
        await new Promise(r => setTimeout(r, 40));
        expect(sent[0]).toMatchObject({ type: 'conversation.item.create', item: { call_id: 'k1' } });
        expect(JSON.parse(sent[0].item.output).status).toBe('UNKNOWN');
        expect(sent[1]).toEqual({ type: 'response.create' });
        expect(events.some(e => e.code === 'TOOL_RESULT_TIMEOUT')).toBe(true);
        s.send({ type: 'tool.result', callId: 'k1', result: 'late' }); // nobody waits for it any more: ignored
        expect(sent).toHaveLength(2);
        s.close();
    });

    test('realtime usage and its cost (audio tokens at their own price)', () => {
        const usage = normalizeUsage({ input_tokens: 1100, output_tokens: 500, input_token_details: { text_tokens: 100, audio_tokens: 1000, cached_tokens: 200, cached_tokens_details: { text_tokens: 50, audio_tokens: 150 } }, output_token_details: { text_tokens: 100, audio_tokens: 400 } });
        expect(usage).toMatchObject({ inputTokens: 50, cacheReadTokens: 50, audioCacheReadTokens: 150, audioInputTokens: 850, outputTokens: 100, audioOutputTokens: 400 });
        const price = Price.normalize({ input: 4, output: 16, cacheRead: 0.4, audioInput: 32, audioOutput: 64 });
        expect(CostCalculator.costMicroUsd(usage, price)).toBe(50 * 4 + 200 * 0.4 + 850 * 32 + 100 * 16 + 400 * 64);
    });

    test('image tokens are kept and priced apart; audio or images without their price → unpriced (null), never text-priced', () => {
        const usage = normalizeUsage({ input_tokens: 400, output_tokens: 10, input_token_details: { text_tokens: 100, audio_tokens: 0, image_tokens: 300, cached_tokens: 0 }, output_token_details: { text_tokens: 10, audio_tokens: 0 } });
        expect(usage).toMatchObject({ inputTokens: 100, imageInputTokens: 300, total: 410 });
        expect(CostCalculator.costMicroUsd(usage, Price.normalize({ input: 4, output: 16, imageInput: 5 }))).toBe(100 * 4 + 300 * 5 + 10 * 16);
        expect(CostCalculator.costMicroUsd(usage, Price.normalize({ input: 4, output: 16 }))).toBeNull();
        expect(CostCalculator.costMicroUsd({ audioOutputTokens: 10 }, Price.normalize({ input: 4, output: 16, audioInput: 32 }))).toBeNull();
    });
});

describe('AiGateway.close() drains realtime calls', () => {
    test('the realtime transport is stopped (drained) before the rest', async () => {
        const AiGateway = require('../../../application/facade/AiGateway');
        const order = [];
        const realtime = new AiGatewayRealtimeAdapter({ realtime: { drain: async () => { order.push('drain'); return 0; }, activeSessions: 0, draining: false }, port: 0, host: '127.0.0.1', authenticationService: { authenticate: async () => ({ valid: true }) } });
        await realtime.start();
        const gw = Object.create(AiGateway.prototype);
        gw._transportAdapters = [{ constructor: { name: 'Other' }, stop: async () => order.push('other') }, realtime];
        gw.telemetry = { flush: async () => order.push('flush') };
        await gw.close();
        expect(order).toEqual(['drain', 'other', 'flush']);
    });
});
