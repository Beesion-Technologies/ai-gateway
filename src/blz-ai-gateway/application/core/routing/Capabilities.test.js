// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const CapabilityStage = require('./CapabilityStage');
const LlmProvider = require('../LlmProvider');
const OpenAi = require('../../../infraestructure/input/aiGateway/openai/OpenAiChatCompletions');
const OpenAiResponses = require('../../../infraestructure/input/aiGateway/openai/OpenAiResponses');
const OpenAIAdapter = require('../../../infraestructure/output/llm/OpenAIAdapter');
const GeminiAdapter = require('../../../infraestructure/output/llm/GeminiAdapter');

function provider() {
    const p = new LlmProvider();
    p.register({ id: 'Rich', supportsStructuredOutputs: true, send: jest.fn(async () => ({ message: '{}', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 })),
        card: { models: [{ id: 'rich', capabilities: ['vision', 'tools', 'json_schema'] }] } });
    p.register({ id: 'Plain', send: jest.fn(), card: { models: [{ id: 'text-only', capabilities: ['tools'] }, { id: 'unknown' }] } });
    return p;
}
const ctxOf = (request, extra = {}) => ({ request, adapterId: request.llm.id, model: request.llm.model, ...extra });
const image = { role: 'user', content: [{ type: 'text', text: 'qué es?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] };

describe('CapabilityStage', () => {
    test('what a request needs', () => {
        expect(CapabilityStage.required({ messages: [image], tools: [{}], responseFormat: { type: 'json_object' } })).toEqual(['vision', 'tools', 'json_schema']);
        expect(CapabilityStage.required({ messages: [{ role: 'user', content: 'x' }] })).toEqual([]);
    });

    test('a model that declares capabilities and lacks one → 400; undeclared → not checked', () => {
        const stage = new CapabilityStage(provider());
        expect(() => stage.before(ctxOf({ llm: { id: 'Plain', model: 'text-only' }, messages: [image] })))
            .toThrow(expect.objectContaining({ httpStatus: 400, code: 'MODEL_CAPABILITY_UNSUPPORTED', message: expect.stringContaining('vision') }));
        expect(() => stage.before(ctxOf({ llm: { id: 'Plain', model: 'unknown' }, messages: [image] }))).not.toThrow();
        expect(() => stage.before(ctxOf({ llm: { id: 'Rich', model: 'rich' }, messages: [image] }))).not.toThrow();
    });

    test('virtual model: incompatible candidates are dropped and the request points at the first usable one', () => {
        const stage = new CapabilityStage(provider());
        const ctx = ctxOf({ llm: { id: 'Plain', model: 'text-only' }, messages: [image] }, {
            virtualModel: 'smart', candidates: [{ adapterId: 'Plain', model: 'text-only' }, { adapterId: 'Rich', model: 'rich' }],
        });
        stage.before(ctx);
        expect(ctx.candidates).toEqual([{ adapterId: 'Rich', model: 'rich' }]);
        expect(ctx.request.llm).toMatchObject({ id: 'Rich', model: 'rich' });
        expect(ctx.model).toBe('rich');
        const none = ctxOf({ llm: { id: 'Plain', model: 'text-only' }, messages: [image] }, { virtualModel: 'smart', candidates: [{ adapterId: 'Plain', model: 'text-only' }] });
        expect(() => stage.before(none)).toThrow(expect.objectContaining({ code: 'MODEL_CAPABILITY_UNSUPPORTED' }));
    });
});

describe('Structured outputs', () => {
    const schema = { type: 'object', properties: { temp: { type: 'number' } } };

    test('chat completions response_format → request.responseFormat; bad json_schema → 400', () => {
        expect(OpenAi.toLlmRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema', json_schema: { name: 'w', schema, strict: true } } }).request.responseFormat)
            .toEqual({ type: 'json_schema', json_schema: { name: 'w', schema, strict: true } });
        expect(OpenAi.toLlmRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'text' } }).request.responseFormat).toBeUndefined();
        expect(() => OpenAi.toLlmRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_schema', json_schema: {} } })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    });

    test('Responses text.format (flat json_schema) → the same responseFormat, echoed back', () => {
        const out = OpenAiResponses.toLlmRequest({ model: 'm', input: 'x', text: { format: { type: 'json_schema', name: 'w', schema } } });
        expect(out.request.responseFormat).toEqual({ type: 'json_schema', json_schema: { name: 'w', schema } });
        expect(out.echo.text.format.type).toBe('json_schema');
    });

    test('an adapter that does not declare support → 400 instead of free text passed off as JSON', async () => {
        const p = provider();
        await expect(p.send({ llm: { id: 'Plain', model: 'unknown' }, messages: [{ role: 'user', content: 'x' }], responseFormat: { type: 'json_object' } }, 'k'))
            .rejects.toMatchObject({ httpStatus: 400, code: 'STRUCTURED_OUTPUT_NOT_SUPPORTED' });
        await expect(p.send({ llm: { id: 'Rich', model: 'rich' }, messages: [{ role: 'user', content: 'x' }], responseFormat: { type: 'json_object' } }, 'k')).resolves.toMatchObject({ message: '{}' });
    });

    test('OpenAI passes response_format natively; Gemini converts the schema', () => {
        const rf = { type: 'json_schema', json_schema: { name: 'w', schema } };
        expect(new OpenAIAdapter()._buildParams({ llm: { model: 'gpt-4o' }, messages: [{ role: 'user', content: 'x' }], responseFormat: rf }).response_format).toEqual(rf);
        expect(GeminiAdapter.toGeminiSchema({ type: 'object', additionalProperties: false, properties: { a: { type: ['string', 'null'] } } }))
            .toEqual({ type: 'object', properties: { a: { type: 'string', nullable: true } } });
    });
});
