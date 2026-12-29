// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Runtime kill switch and runtime models of any type.
const LlmProvider = require('./LlmProvider');
const LlmModelService = require('./LlmModelService');
const ModelRouter = require('./routing/ModelRouter');

const OK = { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 };

function provider() {
    const p = new LlmProvider();
    p.register({ id: 'OpenAI', card: { id: 'OpenAI', models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] }, send: async () => OK });
    p.register({ id: 'Azure', card: { id: 'Azure', models: [{ id: 'Azure/gpt-4o' }] }, send: async () => OK });
    return p;
}
const call = (id, model) => ({ llm: { id, model }, messages: [{ role: 'user', content: 'hola' }] });

describe('llmAvailability (kill switch)', () => {
    test('a disabled model or LLM is rejected with 503 MODEL_DISABLED and left out of /v1/models', async () => {
        const p = provider();
        p.setDisabled({ models: ['gpt-4o', 'Azure/gpt-4o'] });
        await expect(p.send(call('OpenAI', 'gpt-4o'), 'k')).rejects.toMatchObject({ httpStatus: 503, code: 'MODEL_DISABLED' });
        await expect(p.send(call('Azure', 'gpt-4o'), 'k')).rejects.toMatchObject({ code: 'MODEL_DISABLED' }); // provider model without prefix
        await expect(p.send(call('OpenAI', 'gpt-4o-mini'), 'k')).resolves.toMatchObject({ message: 'ok' });
        expect(p.listAllModels().map(m => m.id)).toEqual(['gpt-4o-mini']);
        p.setDisabled({ adapters: ['OpenAI'] });
        await expect(p.send(call('OpenAI', 'gpt-4o-mini'), 'k')).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
        p.setDisabled({});
        await expect(p.send(call('OpenAI', 'gpt-4o'), 'k')).resolves.toBeDefined();
        expect(() => LlmProvider.normalizeAvailability({ models: 'gpt-4o' })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    });

    test('a virtual model falls back from a disabled target (like an open circuit)', () => {
        const router = new ModelRouter({ smart: { strategy: 'fallback', targets: ['gpt-4o', 'gpt-4o-mini'] } }, { llmProvider: provider() });
        expect(router.fallbackAllowed('smart', { code: 'MODEL_DISABLED' })).toBe(true);
    });
});

describe('runtime models of any type', () => {
    test('type, capabilities and regions are kept and validated', async () => {
        const p = provider();
        const records = new Map();
        const repository = {
            list: async () => [...records.values()], get: async (id) => records.get(id) ?? null,
            insert: async (r) => { records.set(r.id, r); return true; }, update: async (r) => { records.set(r.id, r); }, delete: async (id) => records.delete(id),
        };
        const service = new LlmModelService({ llmProvider: p, repository });
        await service.save('OpenAI', 'gpt-4o-transcribe-2', { type: 'audio', capabilities: [] });
        expect(p.resolveModel('gpt-4o-transcribe-2')).toMatchObject({ adapterId: 'OpenAI', type: 'audio' });
        await service.save('OpenAI', 'gpt-x', { capabilities: ['tools'], regions: ['eu'] });
        expect(p.modelCapabilities('OpenAI', 'gpt-x')).toEqual(['tools']);
        await expect(service.save('OpenAI', 'bad', { type: 'video' })).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.save('OpenAI', 'bad', { capabilities: 'tools' })).rejects.toMatchObject({ httpStatus: 400 });
    });
});
