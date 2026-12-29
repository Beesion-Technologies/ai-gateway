// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LlmCallPipeline = require('./LlmCallPipeline');
const RequestContext = require('../../helper/RequestContext');

const OK_RESPONSE = { stopReason: 'end_turn', message: 'hola', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 1, cacheReadTokens: 2 }, latency: 42 };

function fakeSpan() {
    return { setAttribute: jest.fn(), setStatus: jest.fn(), recordException: jest.fn(), end: jest.fn(), addEvent: jest.fn() };
}

function fakeTelemetry(span = fakeSpan()) {
    return {
        span,
        startSpan: jest.fn(() => span),
        getTraceParent: jest.fn(() => '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'),
        recordMetric: jest.fn(),
    };
}

function attrs(span) {
    return Object.fromEntries(span.setAttribute.mock.calls);
}

function deps(overrides = {}) {
    return {
        llmProvider: { send: jest.fn(async () => ({ ...OK_RESPONSE })), stream: jest.fn() },
        apiKeyRepository: { getApiKey: jest.fn(async () => 'sk-test') },
        ...overrides,
    };
}

const REQUEST = { llm: { id: 'Claude', model: 'claude-sonnet-4-6' }, messages: [{ role: 'user', content: 'hi' }] };

async function* events(list) {
    for (const e of list) yield e;
}

describe('LlmCallPipeline', () => {
    describe('execute()', () => {
        test('resolves the key of the authenticated user and calls the provider', async () => {
            const d = deps();
            const pipeline = new LlmCallPipeline(d);
            const out = await pipeline.execute({ ...REQUEST, llm: { ...REQUEST.llm, username: 'spoofed' } }, { origin: { username: 'jdoe' } });
            expect(d.apiKeyRepository.getApiKey).toHaveBeenCalledWith('jdoe', 'Claude');
            expect(out.response.message).toBe('hola');
            expect(out.protectedRequest).toBe(out.redactedRequest);
            expect(out.context.status).toBe('ok');
        });

        test('records the llm.call span and the llm.* metrics on every route', async () => {
            const telemetry = fakeTelemetry();
            const pipeline = new LlmCallPipeline(deps({ telemetry }));
            await RequestContext.run({ correlationId: 'req-9' }, () => pipeline.execute(REQUEST, {}, { route: 'llm.call' }));

            expect(telemetry.startSpan).toHaveBeenCalledWith('llm.call', expect.objectContaining({
                'gen_ai.system': 'Claude', 'gen_ai.request.model': 'claude-sonnet-4-6', 'gateway.route': 'llm.call', 'gateway.correlation_id': 'req-9',
            }), null);
            expect(attrs(telemetry.span)).toMatchObject({
                'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 5,
                'gen_ai.usage.cache_write_tokens': 1, 'gen_ai.usage.cache_read_tokens': 2,
                'gen_ai.response.stop_reason': 'end_turn',
            });
            expect(telemetry.span.setStatus).toHaveBeenCalledWith('OK');
            expect(telemetry.span.end).toHaveBeenCalledTimes(1);

            const metric = (name, type) => telemetry.recordMetric.mock.calls.find(c => c[0] === name && (!type || c[2].type === type));
            expect(metric('llm.call')[2]).toMatchObject({ model: 'claude-sonnet-4-6', provider: 'Claude', route: 'llm.call' });
            expect(metric('llm.tokens', 'input')[1]).toBe(10);
            expect(metric('llm.tokens', 'cache_read')[1]).toBe(2);
            expect(metric('llm.latency_ms')[1]).toBe(42);
        });

        test('prompt/completion go on the span only for capture routes (agent turns by default)', async () => {
            const direct = fakeTelemetry();
            await new LlmCallPipeline(deps({ telemetry: direct })).execute(REQUEST, {}, { route: 'llm.call' });
            expect(Object.keys(attrs(direct.span))).not.toContain('gen_ai.prompt');
            expect(Object.keys(attrs(direct.span))).not.toContain('gen_ai.completion');

            const turn = fakeTelemetry();
            await new LlmCallPipeline(deps({ telemetry: turn })).execute(REQUEST, {}, { route: 'a2a.turn', taskId: 't1' });
            expect(attrs(turn.span)['gen_ai.prompt']).toContain('hi');
            expect(attrs(turn.span)['gen_ai.completion']).toBe('hola');
            expect(attrs(turn.span)['task.id']).toBeUndefined(); // set at start, not via setAttribute
            expect(turn.startSpan.mock.calls[0][1]['task.id']).toBe('t1');
        });

        test('with Secure Data: protect → provider → restore, and only protected content is recorded', async () => {
            const guard = {
                protect: jest.fn(async (req) => ({ request: { ...req, messages: [{ role: 'user', content: 'TOKEN' }] }, redactedRequest: { messages: [{ role: 'user', content: 'TOKEN' }] }, session: 's' })),
                restore: jest.fn(async (raw) => ({ response: { ...raw, message: 'REAL' }, redactedResponse: { ...raw, message: 'TOKEN' } })),
            };
            const telemetry = fakeTelemetry();
            const d = deps({ secureDataGuard: guard, telemetry });
            const out = await new LlmCallPipeline(d).execute({ ...REQUEST, messages: [{ role: 'user', content: 'REAL' }] }, {}, { route: 'a2a.turn', taskId: 't1' });

            expect(guard.protect.mock.calls[0][1].taskId).toBe('t1');
            expect(d.llmProvider.send.mock.calls[0][0].messages[0].content).toBe('TOKEN');
            expect(out.response.message).toBe('REAL');
            expect(JSON.stringify(telemetry.span.setAttribute.mock.calls)).not.toContain('REAL');
        });

        test('transformResponse runs before the response is recorded', async () => {
            const telemetry = fakeTelemetry();
            await new LlmCallPipeline(deps({ telemetry })).execute(REQUEST, {}, {
                transformResponse: (res) => { res.stopReason = 'input_required'; },
            });
            expect(attrs(telemetry.span)['gen_ai.response.stop_reason']).toBe('input_required');
        });

        test('a provider error ends the span as ERROR and notifies stages', async () => {
            const telemetry = fakeTelemetry();
            const err = Object.assign(new Error('429 Rate Limit Exceeded'), { httpStatus: 429, code: 'PROVIDER_RATE_LIMITED' });
            const stage = { name: 's', onError: jest.fn() };
            const pipeline = new LlmCallPipeline(deps({ telemetry, stages: [stage], llmProvider: { send: jest.fn(async () => { throw err; }) } }));

            await expect(pipeline.execute(REQUEST)).rejects.toBe(err);
            expect(telemetry.span.setStatus).toHaveBeenCalledWith('ERROR');
            expect(telemetry.span.recordException).toHaveBeenCalledWith(err);
            expect(attrs(telemetry.span)).toMatchObject({ 'error.type': 'PROVIDER_RATE_LIMITED', 'http.response.status_code': 429 });
            expect(telemetry.span.end).toHaveBeenCalledTimes(1);
            expect(stage.onError).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }), err); // 4xx → rejected
            expect(telemetry.recordMetric).not.toHaveBeenCalledWith('llm.call', expect.anything(), expect.anything());
        });

        test('llm.requests by final status and llm.errors by code', async () => {
            const telemetry = fakeTelemetry();
            await new LlmCallPipeline(deps({ telemetry })).execute(REQUEST);
            const rejected = Object.assign(new Error('quota'), { httpStatus: 429, code: 'QUOTA_EXCEEDED' });
            await expect(new LlmCallPipeline(deps({ telemetry, llmProvider: { send: jest.fn(async () => { throw rejected; }) } })).execute(REQUEST)).rejects.toBe(rejected);
            const boom = new Error('boom');
            await expect(new LlmCallPipeline(deps({ telemetry, llmProvider: { send: jest.fn(async () => { throw boom; }) } })).execute(REQUEST)).rejects.toBe(boom);

            const requests = telemetry.recordMetric.mock.calls.filter(c => c[0] === 'llm.requests').map(c => c[2].status);
            expect(requests).toEqual(['ok', 'rejected', 'error']);
            const errors = telemetry.recordMetric.mock.calls.filter(c => c[0] === 'llm.errors').map(c => c[2].error_code);
            expect(errors).toEqual(['QUOTA_EXCEEDED', 'Error']);
        });

        test('stages run in order; a before() that throws rejects the call before the key or the provider', async () => {
            const order = [];
            const d = deps({
                stages: [
                    { name: 'a', before: () => order.push('a.before'), after: () => order.push('a.after') },
                    { name: 'b', before: () => order.push('b.before'), after: (ctx) => order.push(`b.after:${ctx.response.message}`) },
                ],
            });
            await new LlmCallPipeline(d).execute(REQUEST);
            expect(order).toEqual(['a.before', 'b.before', 'a.after', 'b.after:hola']);

            const blocked = deps({ stages: [{ name: 'quota', before: () => { throw Object.assign(new Error('quota'), { httpStatus: 429 }); } }] });
            await expect(new LlmCallPipeline(blocked).execute(REQUEST)).rejects.toThrow('quota');
            expect(blocked.apiKeyRepository.getApiKey).not.toHaveBeenCalled();
            expect(blocked.llmProvider.send).not.toHaveBeenCalled();
        });

        test('a failing onError stage never masks the original error', async () => {
            const err = new Error('provider down');
            const pipeline = new LlmCallPipeline(deps({
                stages: [{ name: 'bad', onError: () => { throw new Error('stage bug'); } }],
                llmProvider: { send: jest.fn(async () => { throw err; }) },
            }));
            await expect(pipeline.execute(REQUEST)).rejects.toBe(err);
        });

        test('addStage() validates and appends', () => {
            const pipeline = new LlmCallPipeline(deps());
            pipeline.addStage({ name: 'x' }).addStage({ name: 'y' });
            expect(pipeline.stageNames).toEqual(['x', 'y']);
            expect(() => pipeline.addStage({})).toThrow('needs a name');
        });

        test('exposes the span trace id to the request log context', async () => {
            const pipeline = new LlmCallPipeline(deps({ telemetry: fakeTelemetry() }));
            const fields = await RequestContext.run({ correlationId: 'c' }, async () => {
                await pipeline.execute(REQUEST);
                return RequestContext.logFields();
            });
            expect(fields.trace_id).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
        });

        test('works without telemetry', async () => {
            await expect(new LlmCallPipeline(deps()).execute(REQUEST)).resolves.toBeDefined();
        });
    });

    describe('stream()', () => {
        test('yields text then done, records TTFT and metrics once', async () => {
            const telemetry = fakeTelemetry();
            const d = deps({ telemetry });
            d.llmProvider.stream.mockReturnValue(events([{ type: 'text', text: 'ho' }, { type: 'text', text: 'la' }, { type: 'done', response: { ...OK_RESPONSE } }]));
            const gen = await new LlmCallPipeline(d).stream(REQUEST, {}, { route: 'llm.stream' });

            const out = [];
            for await (const e of gen) out.push(e);
            expect(out.map(e => e.type)).toEqual(['text', 'text', 'done']);
            expect(Object.keys(attrs(telemetry.span))).toContain('gen_ai.response.time_to_first_token_ms');
            expect(telemetry.startSpan.mock.calls[0][1]).toMatchObject({ 'gateway.stream': true, 'gateway.route': 'llm.stream' });
            expect(telemetry.recordMetric.mock.calls.filter(c => c[0] === 'llm.call')).toHaveLength(1);
            expect(telemetry.span.end).toHaveBeenCalledTimes(1);
        });

        test('streams record TTFT and output tokens/s', async () => {
            const telemetry = fakeTelemetry();
            const d = deps({ telemetry });
            d.llmProvider.stream.mockReturnValue((async function* () {
                yield { type: 'text', text: 'a' };
                await new Promise(r => setTimeout(r, 20));
                yield { type: 'done', response: { ...OK_RESPONSE } };
            })());
            for await (const _ of await new LlmCallPipeline(d).stream(REQUEST)) { /* drain */ }
            const names = telemetry.recordMetric.mock.calls.map(c => c[0]);
            expect(names).toEqual(expect.arrayContaining(['llm.ttft_ms', 'llm.output_tps', 'llm.requests']));
            expect(telemetry.recordMetric.mock.calls.find(c => c[0] === 'llm.output_tps')[1]).toBeGreaterThan(0);
        });

        test('an error before the first event is thrown by stream() itself', async () => {
            const telemetry = fakeTelemetry();
            const d = deps({ telemetry });
            d.llmProvider.stream.mockReturnValue((async function* () { throw Object.assign(new Error('503 Provider Unavailable'), { httpStatus: 503 }); })());
            await expect(new LlmCallPipeline(d).stream(REQUEST)).rejects.toThrow('503');
            expect(telemetry.span.setStatus).toHaveBeenCalledWith('ERROR');
        });

        test('a consumer that stops early ends the span as aborted and notifies stages', async () => {
            const telemetry = fakeTelemetry();
            const stage = { name: 's', onError: jest.fn() };
            const d = deps({ telemetry, stages: [stage] });
            d.llmProvider.stream.mockReturnValue(events([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'done', response: { ...OK_RESPONSE } }]));
            const gen = await new LlmCallPipeline(d).stream(REQUEST);

            for await (const e of gen) { if (e.type === 'text') break; }
            expect(attrs(telemetry.span)['gateway.aborted']).toBe(true);
            expect(telemetry.span.end).toHaveBeenCalledTimes(1);
            expect(stage.onError.mock.calls[0][0].status).toBe('aborted');
            expect(stage.onError.mock.calls[0][1].code).toBe('STREAM_ABORTED');
        });

        test('Secure Data: text is restored through the stream restorer', async () => {
            const restorer = { push: jest.fn(async (t) => t.replace('TOKEN', 'REAL')), finish: jest.fn(async (r) => ({ text: '', response: { ...r, message: 'REAL' } })) };
            const guard = { protect: jest.fn(async (req) => ({ request: req, redactedRequest: req, session: 's' })), streamRestorer: jest.fn(() => restorer) };
            const d = deps({ secureDataGuard: guard });
            d.llmProvider.stream.mockReturnValue(events([{ type: 'text', text: 'TOKEN' }, { type: 'done', response: { ...OK_RESPONSE, message: 'TOKEN' } }]));
            const out = [];
            for await (const e of await new LlmCallPipeline(d).stream(REQUEST)) out.push(e);
            expect(out[0]).toEqual({ type: 'text', text: 'REAL' });
            expect(out[1].response.message).toBe('REAL');
        });

        const TOOL_EVENTS = () => events([
            { type: 'tool_call_delta', index: 0, id: 'c1', name: 'f', arguments: '{"a":' },
            { type: 'tool_call_delta', index: 0, arguments: '1}' },
            { type: 'done', response: { ...OK_RESPONSE, message: null, stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'f', input: { a: 1 } }] } },
        ]);

        test('tool call deltas pass through as they arrive (and count as the first token)', async () => {
            const telemetry = fakeTelemetry();
            const d = deps({ telemetry });
            d.llmProvider.stream.mockReturnValue(TOOL_EVENTS());
            const out = [];
            for await (const e of await new LlmCallPipeline(d).stream(REQUEST)) out.push(e);
            expect(out.map(e => e.type)).toEqual(['tool_call_delta', 'tool_call_delta', 'done']);
            expect(out[0]).toEqual({ type: 'tool_call_delta', index: 0, id: 'c1', name: 'f', arguments: '{"a":' });
            expect(Object.keys(attrs(telemetry.span))).toContain('gen_ai.response.time_to_first_token_ms');
        });

        test('Secure Data on: tool call deltas are withheld, the call goes out restored with done', async () => {
            const restorer = {
                passesToolDeltas: () => false,
                push: jest.fn(async (t) => t),
                finish: jest.fn(async (r) => ({ text: '', response: { ...r, toolCalls: [{ id: 'c1', name: 'f', input: { a: 'REAL' } }] } })),
            };
            const guard = { protect: jest.fn(async (req) => ({ request: req, redactedRequest: req, session: 's' })), streamRestorer: jest.fn(() => restorer) };
            const d = deps({ secureDataGuard: guard });
            d.llmProvider.stream.mockReturnValue(TOOL_EVENTS());
            const out = [];
            for await (const e of await new LlmCallPipeline(d).stream(REQUEST)) out.push(e);
            expect(out.map(e => e.type)).toEqual(['done']);
            expect(out[0].response.toolCalls[0].input).toEqual({ a: 'REAL' });
        });

        test('Secure Data off (restorer without a session): tool call deltas pass', async () => {
            const restorer = { passesToolDeltas: () => true, push: jest.fn(async (t) => t), finish: jest.fn(async (r) => ({ text: '', response: r })) };
            const guard = { protect: jest.fn(async (req) => ({ request: req, redactedRequest: req, session: null })), streamRestorer: jest.fn(() => restorer) };
            const d = deps({ secureDataGuard: guard });
            d.llmProvider.stream.mockReturnValue(TOOL_EVENTS());
            const out = [];
            for await (const e of await new LlmCallPipeline(d).stream(REQUEST)) out.push(e);
            expect(out.map(e => e.type)).toEqual(['tool_call_delta', 'tool_call_delta', 'done']);
        });
    });
});
