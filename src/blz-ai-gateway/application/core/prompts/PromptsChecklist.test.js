// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// "Prompts: versión, etiqueta production, uso con prompt: { name, label }
// — se renderiza; promptVersion en el uso". From the facade (AiGateway.llmCall) through the real
// LlmCallPipeline to the usage record.
const AiGateway = require('../../facade/AiGateway');
const PromptService = require('./PromptService');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const UsageService = require('../usage/UsageService');
const UsageStage = require('../usage/UsageStage');
const { MemoryPromptRepository } = require('../../../infraestructure/output/repository/prompts/PromptRepositories');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const admin = { origin: { username: 'pm', roles: ['prompt-admin'] } };
const caller = { origin: { username: 'ana', roles: ['dev'] } };

function setup() {
    const prompts = new PromptService({ repository: new MemoryPromptRepository(), adminRoles: ['prompt-admin'] });
    const usageRepo = new MemoryUsageRepository();
    const usage = new UsageService({ repository: usageRepo, flushMs: 0 });
    const sent = [];
    const send = jest.fn(async (req) => { sent.push(req); return { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 1 } }; });
    const pipeline = new LlmCallPipeline({ llmProvider: { send, stream: jest.fn() }, apiKeyRepository: { getApiKey: jest.fn(async () => 'k') }, stages: [new UsageStage(usage)] });
    const gw = Object.assign(Object.create(AiGateway.prototype), {
        prompts,
        _orchestrator: { llmCall: async (request, metadata, opts) => (await pipeline.execute(request, metadata, opts)).response },
    });
    return { gw, prompts, usage, usageRepo, sent };
}

describe('Prompts through the facade', () => {
    test('Prompts: label production → that version is rendered before the caller\'s messages and recorded on the usage record', async () => {
        const { gw, prompts, usage, usageRepo, sent } = setup();
        const v = (tone) => ({
            messages: [{ role: 'system', content: `Sos el asistente de {{company}}. Tono ${tone}.` }],
            variables: { type: 'object', required: ['company'], properties: { company: { type: 'string' } } },
            defaults: { temperature: 0.2 },
        });
        await prompts.createVersion('support', v('formal'), admin);   // 1.0.0
        await prompts.createVersion('support', v('informal'), admin); // 1.0.1 (latest, not labelled)
        await prompts.setLabel('support', 'production', '1.0.0', admin);

        const request = (extra = {}) => ({ llm: { id: 'Claude', model: 'claude-haiku-4-5' }, messages: [{ role: 'user', content: 'hola' }], prompt: { name: 'support', label: 'production', variables: { company: 'Acme' } }, ...extra });
        await gw.llmCall(request(), caller);
        expect(sent[0].messages).toEqual([{ role: 'system', content: 'Sos el asistente de Acme. Tono formal.' }, { role: 'user', content: 'hola' }]);
        expect(sent[0].llm.temperature).toBe(0.2);

        // the caller's own value wins over the prompt default
        await gw.llmCall(request({ llm: { id: 'Claude', model: 'claude-haiku-4-5', temperature: 0.9 } }), caller);
        expect(sent[1].llm.temperature).toBe(0.9);

        // moving the label: the next call uses (and records) the new version, no redeploy
        await prompts.setLabel('support', 'production', '1.0.1', admin);
        await gw.llmCall(request(), caller);
        expect(sent[2].messages[0].content).toBe('Sos el asistente de Acme. Tono informal.');

        await usage.flush();
        const { records } = await usageRepo.query({});
        expect(records.map(r => [r.username, r.promptName, r.promptVersion]).sort()).toEqual([
            ['ana', 'support', '1.0.0'], ['ana', 'support', '1.0.0'], ['ana', 'support', '1.0.1'],
        ]);
    });

    test('Prompts: a missing variable or an unknown label → 4xx before the provider, nothing recorded', async () => {
        const { gw, prompts, usage, usageRepo, sent } = setup();
        await prompts.createVersion('support', { messages: [{ role: 'system', content: 'Hola {{company}}' }], variables: { type: 'object', required: ['company'], properties: { company: { type: 'string' } } } }, admin);
        await prompts.setLabel('support', 'production', '1.0.0', admin);
        const base = { llm: { id: 'Claude', model: 'm' }, messages: [{ role: 'user', content: 'x' }] };
        await expect(gw.llmCall({ ...base, prompt: { name: 'support', label: 'production', variables: {} } }, caller)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(gw.llmCall({ ...base, prompt: { name: 'support', label: 'staging', variables: { company: 'A' } } }, caller)).rejects.toMatchObject({ httpStatus: 404 });
        expect(sent).toHaveLength(0);
        await usage.flush();
        expect((await usageRepo.query({})).records).toHaveLength(0);
    });

    test('Prompts: without prompt management configured → 404 PROMPTS_NOT_CONFIGURED', async () => {
        const gw = Object.assign(Object.create(AiGateway.prototype), { prompts: null, _orchestrator: { llmCall: jest.fn() } });
        await expect(gw.llmCall({ llm: { id: 'C', model: 'm' }, messages: [], prompt: { name: 'support', label: 'production' } }, caller))
            .rejects.toMatchObject({ httpStatus: 404, code: 'PROMPTS_NOT_CONFIGURED' });
        expect(gw._orchestrator.llmCall).not.toHaveBeenCalled();
    });
});
