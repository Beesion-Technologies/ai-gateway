// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ModelDefaultsStage = require('./ModelDefaultsStage');
const OpenAIAdapter = require('../../../infraestructure/output/llm/OpenAIAdapter');
const OpenAi = require('../../../infraestructure/input/aiGateway/openai/OpenAiChatCompletions');
const ResponseCacheService = require('../cache/ResponseCacheService');

const ctxOf = (request, extra = {}) => ({ request, username: 'ana', adapterId: request.llm.id, model: request.llm.model, ...extra });

describe('ModelDefaultsStage', () => {
    const stage = new ModelDefaultsStage({
        adapters: { OpenAI: { temperature: 0.7, promptCache: { key: 'session', retention: '24h' } } },
        models: { 'gpt-5-mini': { reasoningEffort: 'low', temperature: 0.3 } },
        virtualModels: { smart: { temperature: 0.1 } },
    });

    test('request > virtual model > model > LLM; only unset fields', async () => {
        let ctx = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-5-mini' }, messages: [] });
        await stage.before(ctx);
        expect(ctx.request.llm).toMatchObject({ temperature: 0.3, reasoningEffort: 'low' });
        ctx = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-5-mini' }, messages: [] }, { virtualModel: 'smart' });
        await stage.before(ctx);
        expect(ctx.request.llm.temperature).toBe(0.1);
        ctx = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-5-mini', temperature: 1 }, messages: [] }, { virtualModel: 'smart' });
        await stage.before(ctx);
        expect(ctx.request.llm.temperature).toBe(1);
        ctx = ctxOf({ llm: { id: 'Claude', model: 'claude-x' }, messages: [] });
        await stage.before(ctx);
        expect(ctx.request.llm).toEqual({ id: 'Claude', model: 'claude-x' });
        expect(ctx.request.promptCache).toBeUndefined();
    });

    test('prompt cache key: per session (parent first), hashed; the client key is namespaced', async () => {
        const a = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-4o' }, messages: [] }, { sessionId: 'child', parentSessionId: 'root' });
        const b = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-4o' }, messages: [] }, { sessionId: 'root' });
        await stage.before(a); await stage.before(b);
        expect(a.request.promptCache).toEqual({ key: expect.stringMatching(/^gw-[0-9a-f]{32}$/), retention: '24h' });
        expect(a.request.promptCache.key).toBe(b.request.promptCache.key);
        expect(a.request.promptCache.key).not.toContain('ana');
        const c = ctxOf({ llm: { id: 'OpenAI', model: 'gpt-4o' }, messages: [], promptCache: { key: 'mine' } });
        await stage.before(c);
        expect(c.request.promptCache).toEqual({ key: expect.stringMatching(/^c-/), retention: '24h' });
    });

    test('validation', () => {
        expect(() => ModelDefaultsStage.normalize({ models: { x: { temperature: 5 } } })).toThrow(/invalid value/);
        expect(() => ModelDefaultsStage.normalize({ models: { x: { foo: 1 } } })).toThrow(/not a supported/);
        expect(() => ModelDefaultsStage.normalize({ other: {} })).toThrow(/unknown section/);
        expect(() => ModelDefaultsStage.normalize({ adapters: { OpenAI: { promptCache: { key: 'x' } } } })).toThrow(/promptCache.key/);
    });
});

describe('OpenAI wire', () => {
    test('chat mapper accepts reasoning_effort and prompt_cache_*; adapter sends them', () => {
        const { request } = OpenAi.toLlmRequest({ model: 'gpt-5', messages: [{ role: 'user', content: 'x' }], reasoning_effort: 'high', prompt_cache_key: 'k', prompt_cache_retention: '24h' });
        expect(request.llm.reasoningEffort).toBe('high');
        expect(request.promptCache).toEqual({ key: 'k', retention: '24h' });
        const params = new OpenAIAdapter()._buildParams({ ...request, llm: { ...request.llm, model: 'gpt-5' } });
        expect(params).toMatchObject({ reasoning_effort: 'high', prompt_cache_key: 'k', prompt_cache_retention: '24h' });
        expect(() => OpenAi.toLlmRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], prompt_cache_retention: '1y' })).toThrow();
    });

    test('the prompt cache key does not change the response cache key', () => {
        const base = { llm: { model: 'm' }, messages: [{ role: 'user', content: 'x' }] };
        expect(ResponseCacheService.key({ request: base })).toBe(ResponseCacheService.key({ request: { ...base, promptCache: { key: 'a' } } }));
    });
});
