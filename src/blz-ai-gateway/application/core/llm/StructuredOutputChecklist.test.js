// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// through the
// whole LlmCallPipeline (not just _notTruncated): any provider's reply cut at max_tokens with a
// responseFormat is a 502 before anything reaches the client; with validation on it is never
// retried and a stream is checked before its first byte.
const LlmCallPipeline = require('./LlmCallPipeline');
const StructuredOutputValidator = require('./StructuredOutputValidator');

const RF = { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } } };
const USAGE = { inputTokens: 3, outputTokens: 5 };

function pipelineWith(replies) {
    const queue = [...replies];
    const llmProvider = {
        send: jest.fn(async () => queue.shift()),
        stream: jest.fn(async function* () { const r = queue.shift(); if (r.message) yield { type: 'text', text: r.message }; yield { type: 'done', response: r }; }),
    };
    const apiKeyRepository = { getApiKeyEntry: async () => ({ apiKey: 'k', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'k' };
    return { pipeline: new LlmCallPipeline({ llmProvider, apiKeyRepository }), llmProvider };
}
const req = (extra = {}) => ({ llm: { id: 'OpenAI', model: 'gpt-4o', maxTokens: 4 }, messages: [{ role: 'user', content: 'json please' }], responseFormat: RF, ...extra });
const cut = { message: '{"a": "hol', toolCalls: [], stopReason: 'max_tokens', usage: USAGE };
const whole = { message: '{"a":"hola"}', toolCalls: [], stopReason: 'end_turn', usage: USAGE };

describe('Salida estructurada cortada', () => {
    test('Salida estructurada cortada: execute → 502 STRUCTURED_OUTPUT_TRUNCATED, validation off', async () => {
        const { pipeline } = pipelineWith([cut]);
        await expect(pipeline.execute(req())).rejects.toMatchObject({ httpStatus: 502, code: 'STRUCTURED_OUTPUT_TRUNCATED' });
    });

    test('Salida estructurada cortada: without responseFormat a cut reply is a normal answer (max_tokens)', async () => {
        const { pipeline } = pipelineWith([cut]);
        const out = await pipeline.execute(req({ responseFormat: undefined }));
        expect(out.response).toMatchObject({ stopReason: 'max_tokens', message: '{"a": "hol' });
    });

    test('Salida estructurada cortada: with validation on, never retried (the same cut would repeat) and a stream fails before its first event', async () => {
        const { pipeline, llmProvider } = pipelineWith([cut, whole, cut]);
        pipeline.setStructuredOutputs(new StructuredOutputValidator({ retries: 2 }));
        await expect(pipeline.execute(req())).rejects.toMatchObject({ httpStatus: 502, code: 'STRUCTURED_OUTPUT_TRUNCATED' });
        expect(llmProvider.send).toHaveBeenCalledTimes(1);
        const ok = await pipeline.execute(req());
        expect(ok.response.message).toBe('{"a":"hola"}');
        await expect(pipeline.stream(req())).rejects.toMatchObject({ httpStatus: 502, code: 'STRUCTURED_OUTPUT_TRUNCATED' });
        expect(llmProvider.stream).not.toHaveBeenCalled(); // read whole through send, checked, nothing streamed
    });

});
