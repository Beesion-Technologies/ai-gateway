// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Provider translation details found against ai-gateway.
const GeminiAdapter = require('./GeminiAdapter');
const OpenAIAdapter = require('./OpenAIAdapter');
const ClaudeAdapter = require('./ClaudeAdapter');
const LlmCallPipeline = require('../../../application/core/llm/LlmCallPipeline');

describe('Gemini', () => {
    const g = new GeminiAdapter();

    test('tool results carry the function NAME, consecutive ones share a turn, the last one is sent as functionResponse', () => {
        const contents = g._toGeminiContents([
            { role: 'user', content: 'clima y hora' },
            { role: 'assistant', content: null, tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'weather', arguments: '{"city":"BA"}' } },
                { id: 'c2', type: 'function', function: { name: 'clock', arguments: '{}' } },
            ] },
            { role: 'tool', tool_call_id: 'c1', content: 'soleado' },
            { role: 'tool', tool_call_id: 'c2', content: '10:00' },
        ]);
        expect(contents).toHaveLength(3);
        expect(contents[1]).toEqual({ role: 'model', parts: [{ functionCall: { name: 'weather', args: { city: 'BA' } } }, { functionCall: { name: 'clock', args: {} } }] });
        expect(contents[2]).toEqual({ role: 'user', parts: [
            { functionResponse: { name: 'weather', response: { content: 'soleado' } } },
            { functionResponse: { name: 'clock', response: { content: '10:00' } } },
        ] });
    });

    test('every system message is joined; usage splits cached and adds thinking; finish reasons', () => {
        expect(GeminiAdapter.systemText([{ role: 'system', content: 'a' }, { role: 'user', content: 'x' }, { role: 'system', content: [{ type: 'text', text: 'b' }] }])).toBe('a\n\nb');
        expect(GeminiAdapter.usageOf({ promptTokenCount: 100, cachedContentTokenCount: 60, candidatesTokenCount: 10, thoughtsTokenCount: 30, totalTokenCount: 140 }))
            .toEqual({ inputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 30, total: 140 });
        // audio input (a transcription) is priced apart: out of inputTokens, cached audio stays cached
        expect(GeminiAdapter.usageOf({ promptTokenCount: 420, candidatesTokenCount: 5, totalTokenCount: 425, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 400 }, { modality: 'TEXT', tokenCount: 20 }] }))
            .toEqual({ inputTokens: 20, audioInputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, total: 425 });
        expect(GeminiAdapter.usageOf({ promptTokenCount: 420, cachedContentTokenCount: 100, candidatesTokenCount: 5, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 400 }], cacheTokensDetails: [{ modality: 'AUDIO', tokenCount: 100 }] }))
            .toMatchObject({ inputTokens: 20, audioInputTokens: 300, cacheReadTokens: 100 });
        expect(GeminiAdapter.stopReasonOf('MAX_TOKENS')).toBe('max_tokens');
        expect(GeminiAdapter.stopReasonOf('SAFETY')).toBe('content_filter');
        expect(GeminiAdapter.stopReasonOf('STOP')).toBe('end_turn');
    });

    test('an https image goes as fileData; anything else that is not a data URL is a 400', () => {
        expect(g._toGeminiParts({ content: [{ type: 'image_url', image_url: { url: 'https://x/a.png' } }] })).toEqual([{ fileData: { fileUri: 'https://x/a.png', mimeType: 'image/png' } }]);
        expect(() => g._toGeminiParts({ content: [{ type: 'file', file: { file_data: 'ftp://x' } }] })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    });
});

describe('OpenAI', () => {
    test('cached tokens are a subset of the prompt: fresh input + cacheRead; reasoning reported', () => {
        expect(OpenAIAdapter.usageOf({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 20 } }))
            .toEqual({ inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 50, total: 1050, reasoningTokens: 20 });
    });

    test('finish_reason length / content_filter / refusal', () => {
        const a = new OpenAIAdapter();
        expect(a._toResponse('x', [], {}, Date.now(), 'length').stopReason).toBe('max_tokens');
        expect(a._toResponse('x', [], {}, Date.now(), 'content_filter').stopReason).toBe('content_filter');
        expect(a._toResponse('x', [], {}, Date.now(), 'stop').stopReason).toBe('end_turn');
    });
});

describe('Claude', () => {
    const c = new ClaudeAdapter();

    test('every system message goes to `system`', () => {
        const params = c._buildParams({ llm: { model: 'claude' }, messages: [{ role: 'system', content: 'uno' }, { role: 'system', content: 'dos' }, { role: 'user', content: 'hola' }] });
        expect(params.system[0].text).toBe('uno\n\ndos');
    });

    test('max_tokens / refusal stop reasons; https images by URL', () => {
        const res = (stop_reason) => ({ stop_reason, content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 } });
        expect(c._toResponse(res('max_tokens'), Date.now()).stopReason).toBe('max_tokens');
        expect(c._toResponse(res('refusal'), Date.now()).stopReason).toBe('content_filter');
        expect(c._toClaudeContent([{ type: 'image_url', image_url: { url: 'https://x/a.jpg' } }])).toEqual([{ type: 'image', source: { type: 'url', url: 'https://x/a.jpg' } }]);
        expect(() => c._toClaudeContent([{ type: 'image_url', image_url: { url: 'nope' } }])).toThrow(expect.objectContaining({ httpStatus: 400 }));
    });

    test('a structured output cut at max_tokens is a 502, even without validation', () => {
        const truncated = c._fromStructured(c._toResponse({ stop_reason: 'max_tokens', content: [{ type: 'tool_use', id: 't', name: 'respond_with_r', input: {} }], usage: { input_tokens: 1, output_tokens: 1 } }, Date.now()),
            { responseFormat: { type: 'json_schema', json_schema: { name: 'r', schema: {} } } });
        const pipeline = new LlmCallPipeline({ llmProvider: {}, apiKeyRepository: {} });
        expect(() => pipeline._notTruncated({ responseFormat: { type: 'json_object' } }, truncated)).toThrow(expect.objectContaining({ httpStatus: 502, code: 'STRUCTURED_OUTPUT_TRUNCATED' }));
        expect(pipeline._notTruncated({}, truncated)).toBe(truncated);
    });
});
