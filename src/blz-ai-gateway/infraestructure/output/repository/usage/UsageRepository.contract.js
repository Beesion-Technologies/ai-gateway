// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * Shared contract for every IUsageRepository that can be read back.
 * Usage (in a *.test.js): describeUsageRepositoryContract('Memory', () => new MemoryUsageRepository());
 */
function record(overrides = {}) {
    return {
        id: overrides.id ?? `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`,
        timestamp: '2026-11-19T10:00:00.000Z',
        username: 'jdoe', tenantId: 't1', accountId: 'a1', adapterId: 'Claude', model: 'claude-sonnet-4-6',
        route: 'llm.call', status: 'ok', inputTokens: 10, outputTokens: 5,
        ...overrides,
    };
}

function describeUsageRepositoryContract(name, factory) {
    describe(`${name} — IUsageRepository contract`, () => {
        let repo;
        beforeEach(async () => { repo = await factory(); });

        test('append + get round-trip', async () => {
            const r = record({ id: '00000000-0000-4000-8000-000000000001' });
            await repo.append([r]);
            expect(await repo.get(r.id)).toMatchObject({ id: r.id, username: 'jdoe', inputTokens: 10 });
            expect(await repo.get('00000000-0000-4000-8000-0000000000ff')).toBeNull();
        });

        test('query: newest first, filters, from/to', async () => {
            await repo.append([
                record({ id: '00000000-0000-4000-8000-000000000001', timestamp: '2026-11-19T10:00:00.000Z' }),
                record({ id: '00000000-0000-4000-8000-000000000002', timestamp: '2026-11-19T11:00:00.000Z', username: 'other' }),
                record({ id: '00000000-0000-4000-8000-000000000003', timestamp: '2026-11-19T12:00:00.000Z', status: 'error' }),
            ]);
            const all = await repo.query({});
            expect(all.records.map(r => r.id.slice(-1))).toEqual(['3', '2', '1']);
            expect((await repo.query({ username: 'jdoe' })).records.map(r => r.id.slice(-1))).toEqual(['3', '1']);
            expect((await repo.query({ status: 'error' })).records).toHaveLength(1);
            expect((await repo.query({ from: '2026-11-19T11:00:00.000Z', to: '2026-11-19T12:00:00.000Z' })).records.map(r => r.id.slice(-1))).toEqual(['2']);
        });

        test('query: cursor paging covers every record once, including same-timestamp ties', async () => {
            const ids = ['1', '2', '3', '4', '5'].map(n => `00000000-0000-4000-8000-00000000000${n}`);
            await repo.append(ids.map((id, i) => record({ id, timestamp: i < 3 ? '2026-11-19T10:00:00.000Z' : '2026-11-19T11:00:00.000Z' })));
            const seen = [];
            let cursor;
            do {
                const page = await repo.query({ limit: 2, cursor });
                seen.push(...page.records.map(r => r.id));
                cursor = page.nextCursor;
            } while (cursor);
            expect(seen.sort()).toEqual([...ids].sort());
            expect(new Set(seen).size).toBe(5);
        });

        test('summarize: sums per group, day/month buckets, unpriced counted apart', async () => {
            await repo.append([
                record({ id: '00000000-0000-4000-8000-000000000001', timestamp: '2026-11-18T10:00:00.000Z', tenantId: 't1', model: 'a', costMicroUsd: 100, inputTokens: 10, outputTokens: 1 }),
                record({ id: '00000000-0000-4000-8000-000000000002', timestamp: '2026-11-19T10:00:00.000Z', tenantId: 't1', model: 'a', costMicroUsd: 300, inputTokens: 30, outputTokens: 3 }),
                record({ id: '00000000-0000-4000-8000-000000000003', timestamp: '2026-11-19T11:00:00.000Z', tenantId: 't1', model: 'b', costMicroUsd: null }),
                record({ id: '00000000-0000-4000-8000-000000000004', timestamp: '2026-11-19T12:00:00.000Z', tenantId: 't2', model: 'a', status: 'error', costMicroUsd: null, inputTokens: 0, outputTokens: 0 }),
            ]);
            const byTenantModel = await repo.summarize({ groupBy: ['tenantId', 'model'], from: null, to: null });
            expect(byTenantModel.groupBy).toEqual(['tenantId', 'model']);
            expect(byTenantModel.rows[0]).toMatchObject({ tenantId: 't1', model: 'a', requests: 2, costMicroUsd: 400, inputTokens: 40, outputTokens: 4, errors: 0, unpricedRequests: 0 });
            expect(byTenantModel.rows.find(r => r.model === 'b')).toMatchObject({ requests: 1, costMicroUsd: 0, unpricedRequests: 1 });
            expect(byTenantModel.rows.find(r => r.tenantId === 't2')).toMatchObject({ errors: 1, unpricedRequests: 0 });

            const byDay = await repo.summarize({ groupBy: ['day'], tenantId: 't1', from: null, to: null });
            expect(byDay.rows.map(r => [r.day, r.requests]).sort()).toEqual([['2026-11-18', 1], ['2026-11-19', 2]]);

            const total = await repo.summarize({ groupBy: [], from: '2026-11-19T00:00:00.000Z', to: null });
            expect(total.rows).toEqual([expect.objectContaining({ requests: 3, costMicroUsd: 300 })]);
        });

        test('query: invalid input → 400', async () => {
            await expect(repo.query({ from: 'yesterday' })).rejects.toMatchObject({ httpStatus: 400 });
            await expect(repo.query({ limit: 0 })).rejects.toMatchObject({ httpStatus: 400 });
            await expect(repo.query({ cursor: 'garbage' })).rejects.toMatchObject({ httpStatus: 400 });
        });
    });
}

module.exports = { describeUsageRepositoryContract, record };
