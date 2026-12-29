// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const { interpretConversation } = require('./conversationCost');
const ElevenLabsAdapter = require('../../ElevenLabsAdapter');
const LlmCallPipeline = require('../../../../../application/core/llm/LlmCallPipeline');

const finished = {
    status: 'done',
    metadata: {
        cost_fiat: 0.1234, cost: 1500, call_duration_secs: 95,
        charging: { tier: 'pro', platform_price: 0.1, llm_price: 0.0234, call_charge: 1400, llm_charge: 100, free_minutes_consumed: 0,
            llm_usage: { initiated_generation: { model_usage: { 'gpt-4o-mini': { input: { tokens: 1000, price: 0.02 }, output_total: { tokens: 50, price: 0.0034 } } } } } },
    },
};

describe('ElevenLabs reported cost', () => {
    test('a finished conversation → REPORTED with ElevenLabs amount and breakdown; otherwise PENDING', () => {
        const r = interpretConversation(finished);
        expect(r).toMatchObject({ status: 'REPORTED', costUsd: 0.1234, detail: null });
        expect(r.breakdown).toMatchObject({ platform: { usd: 0.1, credits: 1400 }, llm: { usd: 0.0234, models: { 'gpt-4o-mini': { inputTokens: 1000, outputTokens: 50 } } }, callDurationSecs: 95, tier: 'pro' });
        expect(interpretConversation(null).status).toBe('PENDING');
        expect(interpretConversation({ status: 'processing', metadata: {} }).status).toBe('PENDING');
        expect(interpretConversation({ status: 'done', metadata: {} }).status).toBe('PENDING');
        expect(interpretConversation({ status: 'done', metadata: { charging: { platform_price: 0.1, llm_price: 0.05 } } }).costUsd).toBeCloseTo(0.15);
    });

    test('the adapter reads it with the key the gateway resolves for the user of the calls', async () => {
        const adapter = new ElevenLabsAdapter({ agents: { ASTERISK: 'agent_a' }, apiUrl: 'https://el.test' });
        const fetchImpl = jest.fn(async () => ({ status: 200, ok: true, json: async () => finished }));
        const original = adapter.conversationCost.bind(adapter);
        adapter.conversationCost = (key, id) => original(key, id, { fetchImpl });
        const apiKeyRepository = { getApiKeyEntry: jest.fn(async () => ({ apiKey: 'tenant-key', keyRef: 'r' })) };
        const pipeline = new LlmCallPipeline({ llmProvider: { adapters: new Map([['ElevenLabs', adapter]]) }, apiKeyRepository });
        const out = await pipeline.providerSessionCost({ adapterId: 'ElevenLabs', username: 'ana', providerSessionId: 'conv_1' });
        expect(out.status).toBe('REPORTED');
        expect(apiKeyRepository.getApiKeyEntry).toHaveBeenCalledWith('ana', 'ElevenLabs', undefined);
        expect(fetchImpl).toHaveBeenCalledWith('https://el.test/v1/convai/conversations/conv_1', expect.objectContaining({ headers: { 'xi-api-key': 'tenant-key' } }));
        await expect(pipeline.providerSessionCost({ adapterId: 'OpenAI', username: 'ana', providerSessionId: 'x' })).rejects.toMatchObject({ httpStatus: 501, code: 'PROVIDER_COST_UNSUPPORTED' });
    });
});
