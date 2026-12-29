// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Estimated ElevenLabs session costs → the cost the provider reported, as adjustment records.
const ProviderCostReconciler = require('./ProviderCostReconciler');
const UsageService = require('./UsageService');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const NOW = Date.parse('2026-11-26T12:00:00Z');
const turn = (id, conv, minutesAgo, cost, extra = {}) => ({
    id, timestamp: new Date(NOW - minutesAgo * 60000).toISOString(), route: 'realtime.turn', adapterId: 'ElevenLabs', model: 'ElevenLabs/agent',
    username: 'ivr', tenantId: 't1', accountId: 'a1', sessionId: `call-${conv}`, providerSessionId: conv, status: 'ok',
    inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costMicroUsd: cost, ...extra,
});

async function setup(reports) {
    const repository = new MemoryUsageRepository();
    await repository.append([
        turn('1', 'conv_done', 30, 40000), turn('2', 'conv_done', 20, 40000),  // estimated $0.08
        turn('3', 'conv_pending', 30, 10000),
        turn('4', 'conv_live', 1, 10000),                                       // last turn 1 min ago: maybe still running
        turn('5', null, 30, 5000, { providerSessionId: null }),
    ]);
    const usage = new UsageService({ repository, flushMs: 0, adminRoles: ['admin'] });
    const pipeline = { providerSessionCost: jest.fn(async ({ providerSessionId }) => reports[providerSessionId] ?? { status: 'PENDING' }) };
    const reconciler = new ProviderCostReconciler({ repository, usage, pipeline, config: { enabled: true, delaySeconds: 120 }, now: () => NOW });
    return { repository, usage, pipeline, reconciler };
}

describe('ProviderCostReconciler', () => {
    test('a finished, reported session gets one adjustment; sums become the provider amount', async () => {
        const { usage, pipeline, reconciler } = await setup({ conv_done: { status: 'REPORTED', costUsd: 0.1234, breakdown: { platform: { usd: 0.1 } } } });
        expect(await reconciler.run()).toEqual({ reported: 1, pending: 1, failed: 0 });
        expect(pipeline.providerSessionCost).toHaveBeenCalledWith({ adapterId: 'ElevenLabs', username: 'ivr', providerSessionId: 'conv_done' });
        expect(pipeline.providerSessionCost).not.toHaveBeenCalledWith(expect.objectContaining({ providerSessionId: 'conv_live' }));
        const admin = { origin: { username: 'boss', roles: ['admin'] } };
        const cost = await usage.sessionCost('call-conv_done', admin);
        expect(cost.costMicroUsd).toBe(123400);
        expect(cost.breakdown.map(b => b.route).sort()).toEqual(['provider.cost_adjustment', 'realtime.turn']);
        const [adj] = (await usage.list({ route: 'provider.cost_adjustment' }, admin)).records;
        expect(adj).toMatchObject({ costMicroUsd: 123400 - 80000, priceVersion: 'provider_reported', tenantId: 't1', providerCost: { reportedMicroUsd: 123400, estimatedMicroUsd: 80000 } });
        // a second pass does nothing for it
        expect((await reconciler.run()).reported).toBe(0);
        expect(pipeline.providerSessionCost.mock.calls.filter(c => c[0].providerSessionId === 'conv_done')).toHaveLength(1);
    });

    test('errors are counted and retried on the next pass; disabled by default; config validation', async () => {
        const { reconciler, pipeline } = await setup({});
        pipeline.providerSessionCost.mockRejectedValueOnce(new Error('ElevenLabs answered 503'));
        expect(await reconciler.run()).toEqual({ reported: 0, pending: 1, failed: 1 });
        expect(ProviderCostReconciler.normalize({}).enabled).toBe(false);
        expect(() => ProviderCostReconciler.normalize({ everySeconds: 1 })).toThrow(/everySeconds/);
        expect(() => ProviderCostReconciler.normalize({ adapters: 'ElevenLabs' })).toThrow(/adapters/);
    });
});
