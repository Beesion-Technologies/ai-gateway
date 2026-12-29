// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const StructuredOutputValidator = require('./StructuredOutputValidator');
const LlmCallPipeline = require('./LlmCallPipeline');

const SCHEMA = {
    type: 'json_schema',
    json_schema: { name: 'weather', schema: { type: 'object', properties: { city: { type: 'string' }, temp: { type: 'number' } }, required: ['city', 'temp'], additionalProperties: false } },
};
const USAGE = { inputTokens: 10, outputTokens: 5, cacheWriteTokens: 0, cacheReadTokens: 0, total: 15 };
const reply = (message) => ({ message, toolCalls: [], stopReason: 'end_turn', usage: { ...USAGE }, latency: 1 });

describe('StructuredOutputValidator', () => {
    const v = new StructuredOutputValidator();

    test('from(): off unless validate: true; validates retries and onFailure', () => {
        expect(StructuredOutputValidator.from(undefined)).toBeNull();
        expect(StructuredOutputValidator.from({ retries: 2 })).toBeNull();
        expect(StructuredOutputValidator.from({ validate: true })).toMatchObject({ retries: 1, onFailure: 'error' });
        expect(() => StructuredOutputValidator.from({ validate: true, retries: 9 })).toThrow(/retries/);
        expect(() => StructuredOutputValidator.from({ validate: true, onFailure: 'ignore' })).toThrow(/onFailure/);
    });

    test('applies only to json_schema (with a schema) and json_object', () => {
        expect(v.applies({ responseFormat: SCHEMA })).toBe(true);
        expect(v.applies({ responseFormat: { type: 'json_object' } })).toBe(true);
        expect(v.applies({})).toBe(false);
    });

    test('json_schema: valid, invalid JSON, schema errors (with the path)', () => {
        expect(v.check(SCHEMA, reply('{"city":"BA","temp":21}'))).toEqual({ valid: true, errors: [] });
        expect(v.check(SCHEMA, reply('Hace 21 grados')).errors[0]).toMatch(/not valid JSON/);
        const bad = v.check(SCHEMA, reply('{"city":"BA","temp":"21"}'));
        expect(bad.valid).toBe(false);
        expect(bad.errors[0]).toMatch(/\$\.temp: is not of a type\(s\) number/);
        expect(v.check(SCHEMA, reply('')).errors[0]).toMatch(/empty/);
    });

    test('a ```json fence is accepted and stripped from the message', () => {
        expect(v.check(SCHEMA, reply('```json\n{"city":"BA","temp":21}\n```'))).toEqual({ valid: true, errors: [], message: '{"city":"BA","temp":21}' });
    });

    test('json_object: must be an object; tool calls are not checked', () => {
        expect(v.check({ type: 'json_object' }, reply('[1,2]')).valid).toBe(false);
        expect(v.check({ type: 'json_object' }, reply('{"a":1}')).valid).toBe(true);
        expect(v.check(SCHEMA, { ...reply(null), toolCalls: [{ id: 'c', name: 'f', input: {} }] }).valid).toBe(true);
    });
});

describe('LlmCallPipeline with structured output validation', () => {
    const REQUEST = { llm: { id: 'OpenAI', model: 'gpt-x' }, messages: [{ role: 'user', content: 'clima en BA' }], responseFormat: SCHEMA };

    function pipeline(replies, cfg = { validate: true, retries: 1 }) {
        const send = jest.fn();
        replies.forEach(r => send.mockResolvedValueOnce(r));
        const telemetry = { recordMetric: jest.fn(), startSpan: () => ({ setAttribute: jest.fn(), setStatus() {}, end() {}, recordException() {} }), getTraceParent: () => null };
        const p = new LlmCallPipeline({ llmProvider: { send, stream: jest.fn() }, apiKeyRepository: { getApiKey: async () => 'k' }, telemetry })
            .setStructuredOutputs(StructuredOutputValidator.from(cfg));
        return { p, send, telemetry };
    }

    test('valid on the first try: one provider call', async () => {
        const { p, send } = pipeline([reply('{"city":"BA","temp":21}')]);
        const { response, context } = await p.execute(REQUEST);
        expect(send).toHaveBeenCalledTimes(1);
        expect(response.message).toBe('{"city":"BA","temp":21}');
        expect(context.structuredOutput).toEqual({ valid: true, retries: 0 });
    });

    test('invalid → asked again with the errors; usage adds both attempts', async () => {
        const { p, send, telemetry } = pipeline([reply('{"city":"BA"}'), reply('{"city":"BA","temp":21}')]);
        const { response, context } = await p.execute(REQUEST);

        expect(send).toHaveBeenCalledTimes(2);
        const retried = send.mock.calls[1][0];
        expect(retried.messages.slice(-2)).toEqual([
            { role: 'assistant', content: '{"city":"BA"}' },
            { role: 'user', content: expect.stringMatching(/schema "weather"[\s\S]*requires property "temp"/) },
        ]);
        expect(REQUEST.messages).toHaveLength(1); // the caller's request is untouched
        expect(response.message).toBe('{"city":"BA","temp":21}');
        expect(response.usage).toMatchObject({ inputTokens: 20, outputTokens: 10, total: 30 });
        expect(context.structuredOutput).toEqual({ valid: true, retries: 1 });
        expect(telemetry.recordMetric).toHaveBeenCalledWith('llm.structured_output_invalid', 1, expect.objectContaining({ model: 'gpt-x' }));
    });

    test('still invalid after the retries → 502 STRUCTURED_OUTPUT_INVALID', async () => {
        const { p, send } = pipeline([reply('nope'), reply('still nope')]);
        await expect(p.execute(REQUEST)).rejects.toMatchObject({ httpStatus: 502, code: 'STRUCTURED_OUTPUT_INVALID', details: { attempts: 2 } });
        expect(send).toHaveBeenCalledTimes(2);
    });

    test('onFailure: return hands back the last reply', async () => {
        const { p } = pipeline([reply('nope')], { validate: true, retries: 0, onFailure: 'return' });
        const { response, context } = await p.execute(REQUEST);
        expect(response.message).toBe('nope');
        expect(context.structuredOutput).toEqual({ valid: false, retries: 0 });
    });

    test('requests without responseFormat are not checked', async () => {
        const { p, send } = pipeline([reply('texto libre')]);
        const { response } = await p.execute({ ...REQUEST, responseFormat: undefined });
        expect(response.message).toBe('texto libre');
        expect(send).toHaveBeenCalledTimes(1);
    });

    test('streams: the checked reply is replayed (never an invalid one), retries included', async () => {
        const { p, send } = pipeline([reply('{"city":"BA"}'), reply('{"city":"BA","temp":21}')]);
        const out = [];
        for await (const e of await p.stream(REQUEST)) out.push(e);
        expect(send).toHaveBeenCalledTimes(2);
        expect(out.map(e => e.type)).toEqual(['text', 'done']);
        expect(out[0].text).toBe('{"city":"BA","temp":21}');
        expect(out[1].response.usage.total).toBe(30);
    });

    test('streams: still invalid → rejected before the first event', async () => {
        const { p } = pipeline([reply('nope'), reply('nope')]);
        await expect(p.stream(REQUEST)).rejects.toMatchObject({ code: 'STRUCTURED_OUTPUT_INVALID' });
    });
});
