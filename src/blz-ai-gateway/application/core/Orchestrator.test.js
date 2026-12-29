// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const Orchestrator = require('./Orchestrator');

function fakeTelemetry(overrides = {}) {
    return {
        startSpan: jest.fn(() => ({
            setAttribute: jest.fn(), setStatus: jest.fn(), recordException: jest.fn(), end: jest.fn(), addEvent: jest.fn()
        })),
        getTraceParent: jest.fn(() => '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'),
        recordMetric: jest.fn(),
        flush: jest.fn(async () => {}),
        ...overrides
    };
}

function fakeDeps(overrides = {}) {
    return {
        llmProvider: { send: jest.fn(async () => ({ stopReason: 'end_turn', message: 'ok', usage: {} })) },
        apiKeyRepository: { getApiKey: jest.fn(async () => 'sk-test') },
        traceRepository: { add: jest.fn(async () => {}), get: jest.fn(async () => []), delete: jest.fn(async () => {}) },
        approvalRepository: { get: jest.fn(), update: jest.fn(), listPending: jest.fn() },
        agentGateway: { getCard: jest.fn(async () => null), sendTask: jest.fn(), getTask: jest.fn() },
        mcpGateway: { callTool: jest.fn(), getTool: jest.fn(async () => null), getConnection: jest.fn(async () => null) },
        pipeline: { buildContext: jest.fn((opts) => ({ ...opts, blocked: false, blockReason: null })), runInput: jest.fn(), runOutput: jest.fn() },
        messageParser: { parse: jest.fn() },
        ...overrides
    };
}

describe('Orchestrator', () => {
    let logSpy;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => { logSpy.mockRestore(); });

    describe('sendTask', () => {
        test('throws when the authorization service denies the skill', async () => {
            const deps = fakeDeps({ authorizationService: { isSkillAllowed: jest.fn(async () => false) } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.sendTask('debtorAgent', { message: { metadata: { skill: 'waive' } } }, { origin: { roles: ['viewer'] } }))
                .rejects.toThrow('Roles "viewer" are not allowed to execute skill "waive" of agent "debtorAgent"');
            expect(deps.agentGateway.sendTask).not.toHaveBeenCalled();
        });

        test('proceeds and forwards trusted roles/username to the agent when authorized', async () => {
            const deps = fakeDeps({
                authorizationService: { isSkillAllowed: jest.fn(async () => true) },
                agentGateway: { getCard: jest.fn(async () => null), sendTask: jest.fn(async () => ({ id: 't1', status: { state: 'submitted' } })) }
            });
            const orchestrator = new Orchestrator(deps);
            const payload = { message: { parts: [{ type: 'text', text: 'hi' }], metadata: { skill: 'search', roles: ['spoofed'], username: 'spoofed-user' } } };

            const result = await orchestrator.sendTask('debtorAgent', payload, { origin: { roles: ['debtor-agent'], username: 'jdoe' } });

            expect(result).toEqual({ id: 't1', status: { state: 'submitted' } });
            const [, securedPayload] = deps.agentGateway.sendTask.mock.calls[0];
            expect(securedPayload.message.metadata.roles).toEqual(['debtor-agent']);
            expect(securedPayload.message.metadata.username).toBe('jdoe');
        });

        test('runs input has run and blocks before delegating when the input pipeline blocks', async () => {
            const deps = fakeDeps({
                agentGateway: { getCard: jest.fn(async () => ({ metadata: { pipeline: { input: ['sanitizer'] } } })), sendTask: jest.fn() },
                pipeline: {
                    buildContext: jest.fn((opts) => ({ ...opts, blocked: false })),
                    runInput: jest.fn((names, context) => { context.blocked = true; context.blockReason = 'toxic'; }),
                    runOutput: jest.fn()
                }
            });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.sendTask('debtorAgent', { message: {} }, {})).rejects.toThrow('Input blocked: toxic');
            expect(deps.agentGateway.sendTask).not.toHaveBeenCalled();
        });

        test('runs the output pipeline after the agent responds and blocks the result when flagged', async () => {
            const deps = fakeDeps({
                agentGateway: {
                    getCard: jest.fn(async () => ({ metadata: { pipeline: { output: ['evaluator'] } } })),
                    sendTask: jest.fn(async () => ({ artifacts: [{ parts: [{ text: 'the answer' }] }] }))
                },
                pipeline: {
                    buildContext: jest.fn((opts) => ({ ...opts, blocked: false })),
                    runInput: jest.fn(),
                    runOutput: jest.fn((names, context) => { context.blocked = true; context.blockReason = 'low quality'; })
                }
            });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.sendTask('debtorAgent', { message: {} }, {})).rejects.toThrow('Output blocked: low quality');
        });

        test('skips authorization entirely when no AuthorizationService is configured', async () => {
            const deps = fakeDeps({ agentGateway: { getCard: jest.fn(async () => null), sendTask: jest.fn(async () => ({ id: 't1' })) } });
            const orchestrator = new Orchestrator(deps);
            await expect(orchestrator.sendTask('debtorAgent', { message: {} }, {})).resolves.toEqual({ id: 't1' });
        });
    });

    describe('send', () => {
        test('emits task_start only on the first turn, then llm_call/llm_response/completed on end_turn', async () => {
            const deps = fakeDeps({ llmProvider: { send: jest.fn(async () => ({ stopReason: 'end_turn', message: 'done', usage: {} })) } });
            const orchestrator = new Orchestrator(deps);

            await orchestrator.send('task-1', { turn: 1, llm: {} }, { isFirstTurn: true, taskContext: { agentName: 'a' } });

            const types = deps.traceRepository.add.mock.calls.map(c => c[1]);
            expect(types).toEqual(['task_start', 'llm_call', 'llm_response', 'completed']);
        });

        test.each(['max_tokens', 'content_filter'])('a %s reply ends the task: completed trace with the reason', async (stopReason) => {
            const deps = fakeDeps({ llmProvider: { send: jest.fn(async () => ({ stopReason, message: 'cut', usage: {} })) } });
            const orchestrator = new Orchestrator(deps);

            const response = await orchestrator.send('task-1', { turn: 1, llm: {} }, { isFirstTurn: true, taskContext: { agentName: 'a' } });

            expect(response.stopReason).toBe(stopReason);
            const calls = deps.traceRepository.add.mock.calls;
            expect(calls.map(c => c[1])).toEqual(['task_start', 'llm_call', 'llm_response', 'completed']);
            expect(calls[3][2]).toMatchObject({ stopReason });
        });

        test('resolves the API key with the authenticated username from metadata.origin', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);

            await orchestrator.send('task-1', { turn: 1, llm: { id: 'Claude', username: 'spoofed' } }, {}, { origin: { username: 'jdoe' } });

            expect(deps.apiKeyRepository.getApiKey).toHaveBeenCalledWith('jdoe', 'Claude');
        });

        test('does not emit task_start on a later turn', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);

            await orchestrator.send('task-1', { turn: 2, llm: {} }, { isFirstTurn: false });

            const types = deps.traceRepository.add.mock.calls.map(c => c[1]);
            expect(types).not.toContain('task_start');
        });

        test('elevates stopReason to input_required when the message parser detects a question', async () => {
            const deps = fakeDeps({
                llmProvider: { send: jest.fn(async () => ({ stopReason: 'end_turn', message: '{"status":"input-required","question":"which account?"}', usage: {} })) },
                // MessageParser.parse() returns { success, data, raw } — the
                // input-required shape lives at .data, not at the top level
                // (see Orchestrator._detectInputRequired). Verified against
                // the real MessageParser.parse() output for this exact message.
                messageParser: { parse: jest.fn(() => ({ success: true, data: { status: 'input-required', question: 'which account?' }, raw: '' })) }
            });
            const orchestrator = new Orchestrator(deps);

            const response = await orchestrator.send('task-1', { turn: 1, llm: {} });

            expect(response.stopReason).toBe('input_required');
            expect(response.question).toBe('which account?');
            const types = deps.traceRepository.add.mock.calls.map(c => c[1]);
            expect(types).toContain('input_required');
            expect(types).not.toContain('completed');
        });

        test('records an error trace and rethrows when the LLM call fails', async () => {
            const deps = fakeDeps({ llmProvider: { send: jest.fn(async () => { throw new Error('provider down'); }) } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.send('task-1', { turn: 1, llm: {} })).rejects.toThrow('provider down');
            const errorCall = deps.traceRepository.add.mock.calls.find(c => c[1] === 'error');
            expect(errorCall[2].message).toBe('provider down');
        });

        // cross-references the business trace (TraceRepository,
        // what a2aGetTrace/the UI shows) with the technical OTel trace_id.
        test('enriches trace entries with otelTraceId once the task.execute span is open', async () => {
            const deps = fakeDeps({ telemetry: fakeTelemetry() });
            const orchestrator = new Orchestrator(deps);

            await orchestrator.send('task-1', { turn: 1, llm: {} }, { isFirstTurn: true, taskContext: { agentName: 'a' } });

            const calls = deps.traceRepository.add.mock.calls;
            // task_start itself is written just before _startTaskSpan() opens the
            // span, so it's the one entry with no otelTraceId yet — everything
            // after (llm_call, llm_response, completed) has it.
            expect(calls.map(c => c[1])).toEqual(['task_start', 'llm_call', 'llm_response', 'completed']);
            expect(calls[0][2].otelTraceId).toBeUndefined();
            for (const [, , data] of calls.slice(1)) {
                expect(data.otelTraceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
            }
        });

        test('does not add otelTraceId without telemetry configured', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);

            await orchestrator.send('task-1', { turn: 1, llm: {} }, { isFirstTurn: true, taskContext: { agentName: 'a' } });

            const [, , data] = deps.traceRepository.add.mock.calls[0];
            expect(data.otelTraceId).toBeUndefined();
        });
    });

    describe('llmCall', () => {
        test('resolves the API key by username/adapter id and dispatches through LlmProvider', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);

            await orchestrator.llmCall({ llm: { username: 'jdoe', id: 'claude' } });

            expect(deps.apiKeyRepository.getApiKey).toHaveBeenCalledWith('jdoe', 'claude');
            expect(deps.llmProvider.send).toHaveBeenCalledWith({ llm: { username: 'jdoe', id: 'claude' } }, 'sk-test', { timeoutMs: 600000, keyRef: null });
        });

        test('prefers the authenticated username (metadata.origin.username) over the client-declared one', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);

            await orchestrator.llmCall(
                { llm: { username: 'spoofed', id: 'claude' } },
                { origin: { username: 'jdoe' } }
            );

            expect(deps.apiKeyRepository.getApiKey).toHaveBeenCalledWith('jdoe', 'claude');
        });
    });

    describe('llmStream', () => {
        const collect = async (gen) => { const out = []; for await (const e of gen) out.push(e); return out; };
        const streamOf = (...events) => jest.fn(async function* () { yield* events; });

        test('same key resolution as llmCall; yields the provider events', async () => {
            const final = { stopReason: 'end_turn', message: 'Hola', toolCalls: [], usage: {} };
            const deps = fakeDeps({ llmProvider: { stream: streamOf({ type: 'text', text: 'Hola' }, { type: 'done', response: final }) } });
            const orchestrator = new Orchestrator(deps);

            const events = await collect(await orchestrator.llmStream({ llm: { username: 'spoofed', id: 'Claude' } }, { origin: { username: 'jdoe' } }));

            expect(deps.apiKeyRepository.getApiKey).toHaveBeenCalledWith('jdoe', 'Claude');
            expect(events).toEqual([{ type: 'text', text: 'Hola' }, { type: 'done', response: final }]);
        });

        test('provider errors before the first event reject llmStream() itself (plain HTTP error possible)', async () => {
            const deps = fakeDeps({ llmProvider: { stream: jest.fn(async function* () { throw new Error('[LlmProvider] 429 Rate Limit Exceeded'); }) } });
            await expect(new Orchestrator(deps).llmStream({ llm: { id: 'Claude' } })).rejects.toThrow('429');
        });

        test('with Secure Data: protect() before the API key; text and final response restored', async () => {
            const REAL = 'carlos@empresa.com';
            const order = [];
            const secureDataGuard = {
                protect: jest.fn(async (request) => { order.push('protect'); return { request: { ...request, messages: [{ role: 'user', content: 'a <EMAIL_ADDRESS_1>' }] }, session: { s: 1 } }; }),
                streamRestorer: jest.fn(() => ({
                    push: async (t) => t.replace('<EMAIL_ADDRESS_1>', REAL),
                    finish: async (r) => ({ text: '', response: { ...r, message: `ok ${REAL}` } }),
                })),
            };
            const deps = fakeDeps({
                secureDataGuard,
                apiKeyRepository: { getApiKey: jest.fn(async () => { order.push('apiKey'); return 'k'; }) },
                llmProvider: { stream: streamOf({ type: 'text', text: 'ok <EMAIL_ADDRESS_1>' }, { type: 'done', response: { stopReason: 'end_turn', message: 'ok <EMAIL_ADDRESS_1>', toolCalls: [], usage: {} } }) },
            });

            const events = await collect(await new Orchestrator(deps).llmStream({ llm: { id: 'Claude' }, messages: [{ role: 'user', content: `a ${REAL}` }] }));

            expect(order).toEqual(['protect', 'apiKey']);
            expect(deps.llmProvider.stream.mock.calls[0][0].messages[0].content).toBe('a <EMAIL_ADDRESS_1>');
            expect(secureDataGuard.streamRestorer).toHaveBeenCalledWith({ s: 1 });
            expect(events).toEqual([{ type: 'text', text: `ok ${REAL}` }, { type: 'done', response: expect.objectContaining({ message: `ok ${REAL}` }) }]);
        });

        test('a Secure Data BLOCK rejects before any API key is decrypted', async () => {
            const deps = fakeDeps({ secureDataGuard: { protect: jest.fn(async () => { throw Object.assign(new Error('blocked'), { httpStatus: 400 }); }) }, llmProvider: { stream: jest.fn() } });
            await expect(new Orchestrator(deps).llmStream({ llm: { id: 'Claude' } })).rejects.toThrow('blocked');
            expect(deps.apiKeyRepository.getApiKey).not.toHaveBeenCalled();
            expect(deps.llmProvider.stream).not.toHaveBeenCalled();
        });
    });

    describe('Secure Data (secureDataGuard)', () => {
        const REAL = 'carlos@empresa.com';
        const TOKEN = '<EMAIL_ADDRESS_1>';

        function fakeGuard() {
            return {
                protect: jest.fn(async (request) => {
                    const masked = JSON.parse(JSON.stringify(request).replaceAll(REAL, TOKEN));
                    return { request: masked, redactedRequest: masked, session: { id: 's' } };
                }),
                restore: jest.fn(async (response) => ({
                    response: JSON.parse(JSON.stringify(response).replaceAll(TOKEN, REAL)),
                    redactedResponse: response,
                })),
            };
        }

        test('the provider receives the protected request and the caller the restored response', async () => {
            const secureDataGuard = fakeGuard();
            const deps = fakeDeps({
                secureDataGuard,
                llmProvider: { send: jest.fn(async () => ({ stopReason: 'tool_use', message: `ok ${TOKEN}`, toolCalls: [{ id: 'c', name: 'mail', input: { to: TOKEN } }], usage: {} })) },
            });
            const orchestrator = new Orchestrator(deps);

            const response = await orchestrator.llmCall({ llm: { id: 'Claude' }, messages: [{ role: 'user', content: `a ${REAL}` }] }, { origin: { username: 'jdoe' } });

            expect(deps.llmProvider.send.mock.calls[0][0].messages[0].content).toBe(`a ${TOKEN}`);
            expect(response.message).toBe(`ok ${REAL}`);
            expect(response.toolCalls[0].input.to).toBe(REAL);
            expect(secureDataGuard.protect).toHaveBeenCalledWith(expect.anything(), { taskId: null, metadata: { origin: { username: 'jdoe' } } });
        });

        test('a blocked request never resolves an API key nor reaches the provider', async () => {
            const deps = fakeDeps({ secureDataGuard: { protect: jest.fn(async () => { throw Object.assign(new Error('blocked'), { httpStatus: 400 }); }), restore: jest.fn() } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.llmCall({ llm: { id: 'Claude' }, messages: [] })).rejects.toThrow('blocked');
            expect(deps.apiKeyRepository.getApiKey).not.toHaveBeenCalled();
            expect(deps.llmProvider.send).not.toHaveBeenCalled();
        });

        test('send() scopes the vault by taskId and records only the protected versions in traces and spans', async () => {
            const span = { setAttribute: jest.fn(), setStatus: jest.fn(), recordException: jest.fn(), end: jest.fn(), addEvent: jest.fn() };
            const secureDataGuard = fakeGuard();
            const deps = fakeDeps({
                secureDataGuard,
                telemetry: fakeTelemetry({ startSpan: jest.fn(() => span) }),
                llmProvider: { send: jest.fn(async () => ({ stopReason: 'end_turn', message: `listo ${TOKEN}`, usage: {} })) },
            });
            const orchestrator = new Orchestrator(deps);

            const response = await orchestrator.send('task-1', { turn: 1, llm: { id: 'Claude' }, messages: [{ role: 'user', content: `a ${REAL}` }] });

            expect(response.message).toBe(`listo ${REAL}`);
            expect(secureDataGuard.protect.mock.calls[0][1].taskId).toBe('task-1');
            const recorded = JSON.stringify([deps.traceRepository.add.mock.calls, span.setAttribute.mock.calls]);
            expect(recorded).not.toContain(REAL);
            expect(recorded).toContain(TOKEN);
        });
    });

    describe('llmListProviders', () => {
        test('passes domains straight through to LlmProvider.listCards()', () => {
            const deps = fakeDeps({ llmProvider: { listCards: jest.fn(() => [{ id: 'Claude' }]) } });
            const orchestrator = new Orchestrator(deps);

            const result = orchestrator.llmListProviders(['finance']);

            expect(deps.llmProvider.listCards).toHaveBeenCalledWith(['finance']);
            expect(result).toEqual([{ id: 'Claude' }]);
        });

        test('domains defaults to null (unfiltered) when omitted', () => {
            const deps = fakeDeps({ llmProvider: { listCards: jest.fn(() => []) } });
            const orchestrator = new Orchestrator(deps);

            orchestrator.llmListProviders();

            expect(deps.llmProvider.listCards).toHaveBeenCalledWith(null);
        });
    });

    describe('callTool', () => {
        test('throws and never reaches McpGateway when the authorization service denies the tool', async () => {
            const isToolAllowed = jest.fn(async () => false);
            const deps = fakeDeps({
                authorizationService: { isToolAllowed },
                mcpGateway: { callTool: jest.fn(async () => ({ content: 'secret', isError: false })), getTool: jest.fn(async () => null), getConnection: jest.fn() }
            });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.callTool('task-1', 'billing__getInvoice', {}, { origin: { roles: ['viewer'] } }))
                .rejects.toThrow('Roles "viewer" are not allowed to call tool "billing__getInvoice"');
            await expect(orchestrator.callTool('task-1', 'billing__getInvoice', {}, { origin: { roles: ['viewer'] } }))
                .rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_FORBIDDEN' });

            expect(isToolAllowed).toHaveBeenCalledWith('billing__getInvoice', ['viewer'], expect.anything());
            expect(deps.mcpGateway.callTool).not.toHaveBeenCalled();
        });

        test('proceeds to McpGateway when the authorization service allows the tool', async () => {
            const deps = fakeDeps({
                authorizationService: { isToolAllowed: jest.fn(async () => true) },
                mcpGateway: { callTool: jest.fn(async () => ({ content: 'ok', isError: false })), getTool: jest.fn(async () => null), getConnection: jest.fn() }
            });
            const orchestrator = new Orchestrator(deps);

            const result = await orchestrator.callTool('task-1', 'billing__getInvoice', {}, { origin: { roles: ['billing-viewer'] } });

            expect(result).toEqual({ content: 'ok', isError: false });
            expect(deps.mcpGateway.callTool).toHaveBeenCalled();
        });

        test('records mcp_call and mcp_result trace entries on success', async () => {
            const deps = fakeDeps({
                mcpGateway: {
                    callTool: jest.fn(async () => ({ content: 'ok', isError: false })),
                    getTool: jest.fn(async () => ({ annotations: { connection: 'billing' } })),
                    getConnection: jest.fn(async () => ({ transport: 'http' }))
                }
            });
            const orchestrator = new Orchestrator(deps);

            await orchestrator.callTool('task-1', 'billing__getInvoice', { id: 1 });

            const calls = deps.traceRepository.add.mock.calls;
            expect(calls.map(c => c[1])).toEqual(['mcp_call', 'mcp_result']);
            expect(calls[0][2].mcpConnection).toEqual({ name: 'billing', transport: 'http' });
        });

        test('records mcp_error and rethrows when the MCP call fails', async () => {
            const deps = fakeDeps({ mcpGateway: { callTool: jest.fn(async () => { throw new Error('mcp down'); }), getTool: jest.fn(async () => null), getConnection: jest.fn() } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.callTool('task-1', 'billing__getInvoice', {})).rejects.toThrow('mcp down');
            const calls = deps.traceRepository.add.mock.calls;
            expect(calls.map(c => c[1])).toEqual(['mcp_call', 'mcp_error']);
        });

        test('never lets a connection-info lookup failure break the actual tool call', async () => {
            const deps = fakeDeps({
                mcpGateway: {
                    callTool: jest.fn(async () => ({ content: 'ok', isError: false })),
                    getTool: jest.fn(async () => { throw new Error('lookup failed'); }),
                    getConnection: jest.fn()
                }
            });
            const orchestrator = new Orchestrator(deps);
            await expect(orchestrator.callTool('task-1', 'billing__getInvoice', {})).resolves.toEqual({ content: 'ok', isError: false });
        });

        // the tool.call span's traceparent is forwarded
        // into McpGateway.callTool's metadata so a websocket-reverse relay can
        // open a child span on the receiving side.
        test('forwards the tool span\'s traceparent into McpGateway.callTool metadata when telemetry is configured', async () => {
            const deps = fakeDeps({
                telemetry: fakeTelemetry(),
                mcpGateway: { callTool: jest.fn(async () => ({ content: 'ok', isError: false })), getTool: jest.fn(async () => null), getConnection: jest.fn() }
            });
            const orchestrator = new Orchestrator(deps);

            await orchestrator.callTool('task-1', 'billing__getInvoice', {}, { origin: { username: 'jdoe' } });

            const [, , calledMetadata] = deps.mcpGateway.callTool.mock.calls[0];
            expect(calledMetadata).toEqual({ origin: { username: 'jdoe' }, traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', toolScope: { id: 'task:task-1' } }); // tool policies scope = the task
        });

        test('traceparent is null without telemetry configured — no error, metadata passes through unchanged otherwise', async () => {
            const deps = fakeDeps({
                mcpGateway: { callTool: jest.fn(async () => ({ content: 'ok', isError: false })), getTool: jest.fn(async () => null), getConnection: jest.fn() }
            });
            const orchestrator = new Orchestrator(deps);

            await orchestrator.callTool('task-1', 'billing__getInvoice', {}, { origin: { username: 'jdoe' } });

            const [, , calledMetadata] = deps.mcpGateway.callTool.mock.calls[0];
            expect(calledMetadata).toEqual({ origin: { username: 'jdoe' }, traceparent: null, toolScope: { id: 'task:task-1' } });
        });
    });

    describe('task budgets', () => {
        test('send() passes the root task id to the pipeline and traces task_budget_exceeded', async () => {
            const err = Object.assign(new Error('task budget "cap" exceeded'), { httpStatus: 402, code: 'TASK_BUDGET_EXCEEDED', details: { limitId: 'cap', rootTaskId: 'root' } });
            const llmCallPipeline = { execute: jest.fn(async () => { throw err; }) };
            const deps = fakeDeps({ llmCallPipeline });
            const orchestrator = new Orchestrator(deps);
            await expect(orchestrator.send('child', { llm: { id: 'X' }, messages: [] }, { taskContext: { agentName: 'a', metadata: { rootTaskId: 'root' } } }, {})).rejects.toBe(err);
            expect(llmCallPipeline.execute.mock.calls[0][2]).toMatchObject({ route: 'a2a.turn', taskId: 'child', rootTaskId: 'root' });
            const types = deps.traceRepository.add.mock.calls.map(c => c[1]);
            expect(types).toEqual(expect.arrayContaining(['task_budget_exceeded', 'error']));
            expect(deps.traceRepository.add.mock.calls.find(c => c[1] === 'task_budget_exceeded')[2]).toMatchObject({ limitId: 'cap', rootTaskId: 'root' });
        });

        test('a top-level task is its own root', async () => {
            const llmCallPipeline = { execute: jest.fn(async () => ({ response: { stopReason: 'tool_use', toolCalls: [], usage: {} }, redactedResponse: {} })) };
            const orchestrator = new Orchestrator(fakeDeps({ llmCallPipeline }));
            await orchestrator.send('t1', { llm: { id: 'X' }, messages: [] }, {}, {});
            expect(llmCallPipeline.execute.mock.calls[0][2].rootTaskId).toBe('t1');
        });
    });

    describe('delegateTask', () => {
        beforeEach(() => jest.useFakeTimers());
        afterEach(() => jest.useRealTimers());

        test('throws when the authorization service denies delegation, without ever calling sendTask', async () => {
            const deps = fakeDeps({ authorizationService: { isSkillAllowed: jest.fn(async () => false) } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.delegateTask({ parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'waive', instruction: 'x' }))
                .rejects.toThrow('Roles "" are not allowed to delegate to skill "debtorAgent__waive"');
            expect(deps.agentGateway.sendTask).not.toHaveBeenCalled();
        });

        test('the sub-task carries the root task id of its tree (task budgets)', async () => {
            const deps = fakeDeps({
                agentGateway: {
                    getCard: jest.fn(),
                    sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                    getTask: jest.fn(async () => ({ status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'ok' }] }] })),
                },
            });
            const orchestrator = new Orchestrator(deps);
            const first = orchestrator.delegateTask({ parentTaskId: 'root', agentName: 'a', skill: 's', instruction: 'x' });
            await jest.advanceTimersByTimeAsync(500);
            await first;
            expect(deps.agentGateway.sendTask.mock.calls[0][1].message.metadata.rootTaskId).toBe('root');

            const nested = orchestrator.delegateTask({ parentTaskId: 'sub-1', agentName: 'b', skill: 's', instruction: 'y', metadata: { rootTaskId: 'root' } });
            await jest.advanceTimersByTimeAsync(500);
            await nested;
            expect(deps.agentGateway.sendTask.mock.calls[1][1].message.metadata.rootTaskId).toBe('root');
        });

        test('polls until a terminal state is reached and returns aggregated usage', async () => {
            const deps = fakeDeps({
                agentGateway: {
                    getCard: jest.fn(),
                    sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                    getTask: jest.fn()
                        .mockResolvedValueOnce({ status: { state: 'working' } })
                        .mockResolvedValueOnce({
                            status: { state: 'completed' },
                            artifacts: [{ parts: [{ text: 'debtor found' }] }],
                            usage: { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 1, cacheReadTokens: 2 }
                        })
                }
            });
            const orchestrator = new Orchestrator(deps);

            const promise = orchestrator.delegateTask({ parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'find 123' });
            await jest.advanceTimersByTimeAsync(500);
            await jest.advanceTimersByTimeAsync(500);
            const result = await promise;

            expect(result.isError).toBe(false);
            expect(result.artifact).toBe('debtor found');
            expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheWriteTokens: 1, cacheReadTokens: 2, total: 18 });

            const a2aResult = deps.traceRepository.add.mock.calls.find(c => c[1] === 'a2a_result');
            expect(a2aResult[2]).toMatchObject({ agent: 'debtorAgent', skill: 'search', state: 'completed' });
        });

        test('marks the result as an error when the sub-task fails', async () => {
            const deps = fakeDeps({
                agentGateway: {
                    getCard: jest.fn(),
                    sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                    getTask: jest.fn(async () => ({ status: { state: 'failed', message: 'boom' } }))
                }
            });
            const orchestrator = new Orchestrator(deps);

            const promise = orchestrator.delegateTask({ parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x' });
            await jest.advanceTimersByTimeAsync(500);
            const result = await promise;

            expect(result.isError).toBe(true);
            expect(result.artifact).toBe('boom');
        });

        test('throws a timeout error once the deadline is exceeded', async () => {
            const deps = fakeDeps({
                agentGateway: {
                    getCard: jest.fn(),
                    sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                    getTask: jest.fn(async () => ({ status: { state: 'working' } }))
                }
            });
            const orchestrator = new Orchestrator(deps);

            const promise = orchestrator.delegateTask({ parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x', timeout: 0 });
            const assertion = expect(promise).rejects.toThrow('Delegation to "debtorAgent" timed out after 0ms');
            await jest.advanceTimersByTimeAsync(500);
            await assertion;
        });

        describe('loop control (hopCount / MAX_HOPS)', () => {
            // Default MAX_HOPS is 10 (BEE_AI_MAX_HOPS unset) — see module-level
            // constant in Orchestrator.js. metadata.hopCount reflects hops already
            // taken to reach this call; delegateTask adds one more for this hop.
            test('rejects with a 429 Loop Limit Exceeded error once hopCount exceeds the default MAX_HOPS (10), before ever calling sendTask', async () => {
                const deps = fakeDeps();
                const orchestrator = new Orchestrator(deps);

                await expect(orchestrator.delegateTask({
                    parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                    metadata: { hopCount: 10 }
                })).rejects.toThrow('[AgentOrchestrator] 429 Loop Limit Exceeded: hop count (11) exceeds MAX_HOPS (10) delegating to agent "debtorAgent"');
                expect(deps.agentGateway.sendTask).not.toHaveBeenCalled();
            });

            test('allows the hop that lands exactly on MAX_HOPS (10)', async () => {
                const deps = fakeDeps({
                    agentGateway: {
                        getCard: jest.fn(),
                        sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                        getTask: jest.fn(async () => ({ status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'ok' }] }], usage: {} }))
                    }
                });
                const orchestrator = new Orchestrator(deps);

                const promise = orchestrator.delegateTask({
                    parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                    metadata: { hopCount: 9 }
                });
                await jest.advanceTimersByTimeAsync(500);
                await expect(promise).resolves.toMatchObject({ isError: false });
            });

            test('records a hop_limit_exceeded trace entry and a telemetry metric on rejection', async () => {
                const telemetry = { recordMetric: jest.fn() };
                const deps = fakeDeps({ telemetry });
                const orchestrator = new Orchestrator(deps);

                await expect(orchestrator.delegateTask({
                    parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                    metadata: { hopCount: 10 }
                })).rejects.toThrow();

                const trace = deps.traceRepository.add.mock.calls.find(c => c[1] === 'hop_limit_exceeded');
                expect(trace[2]).toEqual({ agent: 'debtorAgent', skill: 'search', hopCount: 11, maxHops: 10 });
                expect(telemetry.recordMetric).toHaveBeenCalledWith('hop_limit.exceeded', 1, { agentName: 'debtorAgent', skill: 'search', hopCount: 11 });
            });

            test('propagates the incremented hopCount into the delegated sub-task message metadata', async () => {
                const deps = fakeDeps({
                    agentGateway: {
                        getCard: jest.fn(),
                        sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                        getTask: jest.fn(async () => ({ status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'ok' }] }], usage: {} }))
                    }
                });
                const orchestrator = new Orchestrator(deps);

                const promise = orchestrator.delegateTask({
                    parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                    metadata: { hopCount: 3 }
                });
                await jest.advanceTimersByTimeAsync(500);
                await promise;

                const [, payload] = deps.agentGateway.sendTask.mock.calls[0];
                expect(payload.message.metadata.hopCount).toBe(4);
            });

            test('treats a missing metadata.hopCount as 0 — first hop is always allowed', async () => {
                const deps = fakeDeps({
                    agentGateway: {
                        getCard: jest.fn(),
                        sendTask: jest.fn(async () => ({ id: 'sub-1' })),
                        getTask: jest.fn(async () => ({ status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'ok' }] }], usage: {} }))
                    }
                });
                const orchestrator = new Orchestrator(deps);

                const promise = orchestrator.delegateTask({ parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x' });
                await jest.advanceTimersByTimeAsync(500);
                await expect(promise).resolves.toMatchObject({ isError: false });

                const [, payload] = deps.agentGateway.sendTask.mock.calls[0];
                expect(payload.message.metadata.hopCount).toBe(1);
            });

            test('BEE_AI_MAX_HOPS env var overrides the default at module load time', () => {
                jest.resetModules();
                const previous = process.env.BEE_AI_MAX_HOPS;
                process.env.BEE_AI_MAX_HOPS = '2';
                try {
                    const FreshOrchestrator = require('./Orchestrator');
                    const deps = fakeDeps();
                    const fresh = new FreshOrchestrator(deps);
                    return expect(fresh.delegateTask({
                        parentTaskId: 'p1', agentName: 'debtorAgent', skill: 'search', instruction: 'x',
                        metadata: { hopCount: 2 }
                    })).rejects.toThrow('MAX_HOPS (2)');
                } finally {
                    if (previous === undefined) delete process.env.BEE_AI_MAX_HOPS;
                    else process.env.BEE_AI_MAX_HOPS = previous;
                    jest.resetModules();
                }
            });
        });
    });

    describe('approveTask / rejectTask', () => {
        test('approveTask throws when the approval does not exist', async () => {
            const deps = fakeDeps({ approvalRepository: { get: jest.fn(async () => null), update: jest.fn() } });
            const orchestrator = new Orchestrator(deps);
            await expect(orchestrator.approveTask('a1', 'supervisor')).rejects.toThrow('Approval "a1" not found');
        });

        test('approveTask throws when the approval is no longer pending', async () => {
            const deps = fakeDeps({ approvalRepository: { get: jest.fn(async () => ({ status: 'approved' })), update: jest.fn() } });
            const orchestrator = new Orchestrator(deps);
            await expect(orchestrator.approveTask('a1', 'supervisor')).rejects.toThrow('Approval "a1" is already approved');
        });

        test('approveTask updates the entry and records approval_granted', async () => {
            const deps = fakeDeps({
                approvalRepository: {
                    get: jest.fn(async () => ({ status: 'pending', taskId: 't1', approvedBy: 'supervisor' })),
                    update: jest.fn(async (id, patch) => ({ id, status: patch.status }))
                }
            });
            const orchestrator = new Orchestrator(deps);

            const result = await orchestrator.approveTask('a1', 'supervisor', 'looks fine');

            expect(result).toEqual({ id: 'a1', status: 'approved' });
            expect(deps.approvalRepository.update).toHaveBeenCalledWith('a1', { status: 'approved', reviewedBy: 'supervisor', reviewNote: 'looks fine' });
            const [, type] = deps.traceRepository.add.mock.calls[0];
            expect(type).toBe('approval_granted');
        });

        test('rejectTask updates the entry and records approval_rejected', async () => {
            const deps = fakeDeps({
                approvalRepository: {
                    get: jest.fn(async () => ({ status: 'pending', taskId: 't1', approvedBy: 'supervisor' })),
                    update: jest.fn(async (id, patch) => ({ id, status: patch.status }))
                }
            });
            const orchestrator = new Orchestrator(deps);

            const result = await orchestrator.rejectTask('a1', 'supervisor', 'not valid');

            expect(result.status).toBe('rejected');
            const [, type] = deps.traceRepository.add.mock.calls[0];
            expect(type).toBe('approval_rejected');
        });
    });

    describe('trace helpers', () => {
        test('_addTrace is a full no-op when taskId is falsy — no repository call, no event emitted either', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);
            const listener = jest.fn();
            orchestrator.on('trace', listener);

            await orchestrator.addTrace(null, 'custom', { x: 1 });

            expect(deps.traceRepository.add).not.toHaveBeenCalled();
            expect(listener).not.toHaveBeenCalled();
        });

        test('emits a trace event alongside the repository write when taskId is present', async () => {
            const deps = fakeDeps();
            const orchestrator = new Orchestrator(deps);
            const listener = jest.fn();
            orchestrator.on('trace', listener);

            await orchestrator.addTrace('t1', 'custom', { x: 1 });

            expect(listener).toHaveBeenCalledWith({ taskId: 't1', type: 'custom', data: { x: 1 } });
        });

        test('getTrace/deleteTrace delegate straight to the repository', async () => {
            const deps = fakeDeps({ traceRepository: { add: jest.fn(), get: jest.fn(async () => ['entry']), delete: jest.fn(async () => {}) } });
            const orchestrator = new Orchestrator(deps);

            await expect(orchestrator.getTrace('t1')).resolves.toEqual(['entry']);
            await orchestrator.deleteTrace('t1');
            expect(deps.traceRepository.delete).toHaveBeenCalledWith('t1');
        });

        test('getTraceComplete nests the delegated task trace under its agent_call entry', async () => {
            const deps = fakeDeps({
                traceRepository: {
                    add: jest.fn(),
                    get: jest.fn(async (taskId) => {
                        if (taskId === 'parent') return [{ type: 'agent_call', data: { delegatedTaskId: 'child' } }];
                        if (taskId === 'child') return [{ type: 'llm_call', data: {} }];
                        return [];
                    })
                }
            });
            const orchestrator = new Orchestrator(deps);

            const trace = await orchestrator.getTraceComplete('parent');

            expect(trace).toHaveLength(1);
            expect(trace[0].trace).toEqual([{ type: 'llm_call', data: {} }]);
        });

        test('getTraceComplete is cycle-safe when a task delegates back to an ancestor', async () => {
            const deps = fakeDeps({
                traceRepository: {
                    add: jest.fn(),
                    get: jest.fn(async (taskId) => {
                        if (taskId === 'a') return [{ type: 'agent_call', data: { delegatedTaskId: 'b' } }];
                        if (taskId === 'b') return [{ type: 'agent_call', data: { delegatedTaskId: 'a' } }];
                        return [];
                    })
                }
            });
            const orchestrator = new Orchestrator(deps);

            // 'a' delegates to 'b', 'b' delegates back to 'a' — the second hop into 'a'
            // is cut short (visited already has 'a') and its nested trace comes back empty.
            await expect(orchestrator.getTraceComplete('a')).resolves.toEqual([
                {
                    type: 'agent_call', data: { delegatedTaskId: 'b' },
                    trace: [{ type: 'agent_call', data: { delegatedTaskId: 'a' }, trace: [] }]
                }
            ]);
        });
    });
});
