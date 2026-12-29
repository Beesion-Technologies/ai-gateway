// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const FeedbackService = require('./FeedbackService');
const { MemoryFeedbackRepository } = require('../../../infraestructure/output/repository/feedback/FeedbackRepositories');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');
const ModelRouter = require('../routing/ModelRouter');
const RouterStage = require('../routing/RouterStage');

const llmProvider = {
    resolveModel: (m) => ({ 'model-a': { adapterId: 'A', providerModel: 'model-a' }, 'model-b': { adapterId: 'B', providerModel: 'model-b' } })[m] ?? null,
    setVirtualModels: () => {},
};
const experiment = { strategy: 'experiment', targets: [{ variant: 'control', model: 'model-a', weight: 50 }, { variant: 'candidate', model: 'model-b', weight: 50 }] };

describe('A/B experiments (strategy: experiment)', () => {
    test('the same user always gets the same variant; users split by weight; the call records it', () => {
        const router = new ModelRouter({ ab: experiment }, { llmProvider });
        const assignments = {};
        for (let i = 0; i < 400; i++) {
            const ctx = { username: `user-${i}` };
            const [first] = router.candidates('ab', ctx);
            assignments[ctx.experiment.variant] = (assignments[ctx.experiment.variant] ?? 0) + 1;
            expect(router.candidates('ab', { username: `user-${i}` })[0]).toEqual(first); // stable
            expect(ctx.experiment.name).toBe('ab');
        }
        expect(assignments.control).toBeGreaterThan(150);
        expect(assignments.candidate).toBeGreaterThan(150);
        // the other variant stays as fallback candidate
        expect(router.candidates('ab', { username: 'x' })).toHaveLength(2);
    });

    test('weights 100/0 send everyone to one variant; sticky tenant resolves the caller first', async () => {
        const router = new ModelRouter({
            all: { ...experiment, targets: [{ variant: 'control', model: 'model-a', weight: 100 }, { variant: 'candidate', model: 'model-b', weight: 0 }] },
            byTenant: { ...experiment, sticky: 'tenant' },
        }, { llmProvider });
        expect(router.candidates('all', { username: 'u' })[0].model).toBe('model-a');
        const stage = new RouterStage(router).setCallerDirectory({ identify: async (ctx) => (ctx.caller = { tenantId: 'acme' }) });
        const a = { request: { llm: { model: 'byTenant' } }, username: 'ana' };
        const b = { request: { llm: { model: 'byTenant' } }, username: 'beto' };
        await stage.before(a);
        await stage.before(b);
        expect(a.experiment.variant).toBe(b.experiment.variant); // same tenant → same variant
    });

    test('invalid experiments are rejected', () => {
        expect(() => new ModelRouter({ x: { ...experiment, sticky: 'planet' } }, { llmProvider })).toThrow(/sticky/);
        expect(() => new ModelRouter({ x: { strategy: 'experiment', targets: [{ variant: 'v', model: 'model-a' }, { variant: 'v', model: 'model-b' }] } }, { llmProvider })).toThrow(/distinct/);
    });
});

describe('FeedbackService', () => {
    async function setup() {
        const usage = new MemoryUsageRepository();
        await usage.append([
            { id: 'u1', username: 'ana', correlationId: 'c1', model: 'model-a', experiment: 'ab', variant: 'control', promptName: 'support', promptVersion: '1.0.0', route: 'llm.call' },
            { id: 'u2', username: 'ana', correlationId: 'c2', model: 'model-b', experiment: 'ab', variant: 'candidate', route: 'llm.call' },
            { id: 'u3', username: 'beto', correlationId: 'c3', model: 'model-b', experiment: 'ab', variant: 'candidate', route: 'llm.call' },
        ]);
        return new FeedbackService({ repository: new MemoryFeedbackRepository(), usageRepository: usage, adminRoles: ['analyst'] });
    }
    const md = (username, roles = []) => ({ origin: { username, roles } });

    test('attached to the caller\'s own call (by usageId or correlation id), copying model/prompt/variant', async () => {
        const s = await setup();
        expect(await s.submit({ usageId: 'u1', score: 1, comment: 'bien', tags: ['tono'] }, md('ana'))).toMatchObject({ usageId: 'u1' });
        await s.submit({ correlationId: 'c2', score: -1 }, md('ana'));
        const [last] = (await s.list({}, md('ana'))).feedback;
        expect(last).toMatchObject({ usageId: 'u2', model: 'model-b', experiment: 'ab', variant: 'candidate', score: -1 });
        await expect(s.submit({ usageId: 'u3', score: 1 }, md('ana'))).rejects.toMatchObject({ httpStatus: 404 }); // someone else's call
        await expect(s.submit({ usageId: 'u1', score: 2 }, md('ana'))).rejects.toMatchObject({ httpStatus: 400 });
        await expect(s.submit({ usageId: 'u1', score: 1 }, {})).rejects.toMatchObject({ httpStatus: 403 });
    });

    test('summary by variant / prompt version: averages and counts; own data unless admin', async () => {
        const s = await setup();
        await s.submit({ usageId: 'u1', score: 1 }, md('ana'));
        await s.submit({ usageId: 'u2', score: -1 }, md('ana'));
        await s.submit({ usageId: 'u3', score: 0.5 }, md('beto'));
        const all = await s.summary({ groupBy: 'variant' }, md('x', ['analyst']));
        expect(Object.fromEntries(all.rows.map(r => [r.variant, [r.count, r.avgScore]]))).toEqual({ control: [1, 1], candidate: [2, -0.25] });
        const own = await s.summary({ groupBy: 'variant' }, md('beto'));
        expect(own.rows).toEqual([expect.objectContaining({ variant: 'candidate', count: 1, avgScore: 0.5 })]);
        await expect(s.summary({ groupBy: 'username' }, md('x', ['analyst']))).rejects.toMatchObject({ httpStatus: 400 });
    });
});
