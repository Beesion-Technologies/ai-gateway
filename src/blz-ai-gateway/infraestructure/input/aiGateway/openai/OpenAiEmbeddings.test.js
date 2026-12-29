// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OpenAiEmbeddings = require('./OpenAiEmbeddings');
const LlmProvider = require('../../../../application/core/LlmProvider');
const LlmCallPipeline = require('../../../../application/core/llm/LlmCallPipeline');
const LlmRetryPolicy = require('../../../../application/core/resilience/LlmRetryPolicy');
const CostStage = require('../../../../application/core/finops/CostStage');
const PriceCatalog = require('../../../../application/core/finops/PriceCatalog');
const UsageStage = require('../../../../application/core/usage/UsageStage');
const UsageService = require('../../../../application/core/usage/UsageService');
const MemoryUsageRepository = require('../../../output/repository/usage/MemoryUsageRepository');

describe('OpenAiEmbeddings mapper', () => {
    test('maps the request; a single string becomes a list', () => {
        expect(OpenAiEmbeddings.toEmbedRequest({ model: 'e', input: 'hola', dimensions: 256 })).toEqual({
            model: 'e', encodingFormat: 'float', request: { llm: { model: 'e' }, input: ['hola'], dimensions: 256 },
        });
    });

    test.each([
        [{ input: 'x' }, 'missing_model'],
        [{ model: 'e', input: [] }, 'invalid_input'],
        [{ model: 'e', input: [[1, 2, 3]] }, 'unsupported_input'],
        [{ model: 'e', input: [''] }, 'invalid_input'],
        [{ model: 'e', input: 'x', encoding_format: 'int8' }, 'invalid_value'],
        [{ model: 'e', input: 'x', dimensions: 0 }, 'invalid_value'],
        [{ model: 'e', input: 'x', truncate: true }, 'unsupported_parameter'],
    ])('rejects %j with 400 %s', (body, code) => {
        expect(() => OpenAiEmbeddings.toEmbedRequest(body)).toThrow(expect.objectContaining({ httpStatus: 400, code }));
    });

    test('response in OpenAI shape, ordered by index; base64 = little-endian float32', () => {
        const result = { data: [{ index: 1, embedding: [0.5, -1] }, { index: 0, embedding: [1, 2] }], usage: { inputTokens: 7 } };
        const out = OpenAiEmbeddings.toResponse(result, 'e');
        expect(out).toEqual({ object: 'list', model: 'e', usage: { prompt_tokens: 7, total_tokens: 7 },
            data: [{ object: 'embedding', index: 0, embedding: [1, 2] }, { object: 'embedding', index: 1, embedding: [0.5, -1] }] });
        const b64 = OpenAiEmbeddings.toResponse(result, 'e', 'base64').data[0].embedding;
        const bytes = Buffer.from(b64, 'base64');
        expect(Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4))).toEqual([1, 2]);
    });
});

function embedProvider(embed) {
    const p = new LlmProvider();
    p.register({
        id: 'Emb',
        card: { models: [{ id: 'chat-m', default: true }, { id: 'emb-m', type: 'embedding', price: { input: 0.1, output: 0 } }] },
        send: jest.fn(),
        embed: embed ?? jest.fn(async (_k, { input }) => ({ data: input.map((t, index) => ({ index, embedding: [t.length, 1] })), usage: { inputTokens: 40 } })),
    });
    return p;
}

describe('LlmProvider.embed', () => {
    test('model types are indexed (chat by default)', () => {
        const p = embedProvider();
        expect(p.resolveModel('emb-m').type).toBe('embedding');
        expect(p.resolveModel('chat-m').type).toBe('chat');
    });

    test('normalizes usage and checks the shape', async () => {
        const p = embedProvider();
        const out = await p.embed({ llm: { id: 'Emb', model: 'emb-m' }, input: ['ab', 'cde'] }, 'k');
        expect(out.data).toEqual([{ index: 0, embedding: [2, 1] }, { index: 1, embedding: [3, 1] }]);
        expect(out.usage).toEqual({ inputTokens: 40, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 40 });
        const bad = embedProvider(jest.fn(async () => ({ data: [] })));
        await expect(bad.embed({ llm: { id: 'Emb', model: 'emb-m' }, input: ['x'] }, 'k')).rejects.toMatchObject({ httpStatus: 502 });
    });

    test('an LLM without embed() → 400; provider errors classified as for chat', async () => {
        const p = new LlmProvider();
        p.register({ id: 'NoEmb', card: { models: [{ id: 'm' }] }, send: jest.fn() });
        await expect(p.embed({ llm: { id: 'NoEmb', model: 'm' }, input: ['x'] }, 'k')).rejects.toMatchObject({ httpStatus: 400, code: 'EMBEDDINGS_NOT_SUPPORTED' });
        const failing = embedProvider(jest.fn(async () => { throw Object.assign(new Error('down'), { status: 503 }); }));
        await expect(failing.embed({ llm: { id: 'Emb', model: 'emb-m' }, input: ['x'] }, 'k')).rejects.toMatchObject({ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' });
    });
});

describe('LlmCallPipeline.embed', () => {
    test('Secure Data protects the input; cost and usage record like any call', async () => {
        const embed = jest.fn(async (_k, { input }) => ({ data: input.map((t, index) => ({ index, embedding: [index] })), usage: { inputTokens: 1000 } }));
        const llmProvider = embedProvider(embed);
        const guard = {
            protect: jest.fn(async (req) => ({
                request: { ...req, messages: req.messages.map(m => ({ ...m, content: m.content.replace('jdoe@acme.com', '<EMAIL_ADDRESS>') })) },
                redactedRequest: req, session: null,
            })),
        };
        const repository = new MemoryUsageRepository();
        const usage = new UsageService({ repository, flushMs: 0 });
        const pipeline = new LlmCallPipeline({
            llmProvider, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, secureDataGuard: guard,
            retryPolicy: new LlmRetryPolicy(),
            stages: [new CostStage(await new PriceCatalog({ llmProvider }).init()), new UsageStage(usage)],
        });
        const { response, context } = await pipeline.embed({ llm: { id: 'Emb', model: 'emb-m' }, input: ['mail jdoe@acme.com', 'hola'] }, { origin: { username: 'u' } });
        expect(embed.mock.calls[0][1].input).toEqual(['mail <EMAIL_ADDRESS>', 'hola']);
        expect(response.data).toHaveLength(2);
        expect(context.costMicroUsd).toBe(100); // 1000 tokens × 0.1 USD/1M
        await usage.flush();
        expect((await repository.query({})).records[0]).toMatchObject({ route: 'openai.embeddings', model: 'emb-m', inputTokens: 1000, outputTokens: 0, costMicroUsd: 100, status: 'ok' });
    });
});
