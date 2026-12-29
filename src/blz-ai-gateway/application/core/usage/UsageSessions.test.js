// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Sessions, session cost, averages/first-last and error details of usage records.
const UsageService = require('./UsageService');
const UsageRecord = require('./UsageRecord');
const UsageSummary = require('./UsageSummary');
const CallContext = require('../llm/CallContext');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const rec = (id, at, extra = {}) => ({ id, timestamp: `2026-11-20T10:0${at}:00.000Z`, username: 'ana', status: 'ok', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: 100, durationMs: 200, ttftMs: null, ...extra });

async function setup() {
    const repository = new MemoryUsageRepository();
    await repository.append([
        rec('1', 1, { sessionId: 'MAIN-42', adapterId: 'OpenAI', model: 'gpt-4o', route: 'llm.call', ttftMs: 50 }),
        rec('2', 3, { sessionId: 'MAIN-42', adapterId: 'OpenAI', model: 'gpt-realtime', route: 'realtime.turn', audioInputTokens: 300, audioOutputTokens: 500, costMicroUsd: null, durationMs: 400 }),
        rec('3', 2, { sessionId: 'sub-7', parentSessionId: 'MAIN-42', adapterId: 'Claude', model: 'claude', route: 'llm.call', status: 'error', errorCode: 'PROVIDER_ERROR', httpStatus: 502, costMicroUsd: null }),
        rec('4', 4, { adapterId: 'Claude', model: 'claude', route: 'llm.call' }),
    ]);
    return new UsageService({ repository, flushMs: 0, adminRoles: ['admin'] });
}
const admin = { origin: { username: 'boss', roles: ['admin'] } };

describe('usage sessions', () => {
    test('one row per session, newest first, with search and paging; records without a session left out', async () => {
        const usage = await setup();
        const all = await usage.sessions({}, admin);
        expect(all.total).toBe(2);
        expect(all.sessions.map(s => s.sessionId)).toEqual(['MAIN-42', 'sub-7']);
        expect(all.sessions[0]).toMatchObject({ requests: 2, firstAt: '2026-11-20T10:01:00.000Z', lastAt: '2026-11-20T10:03:00.000Z', costMicroUsd: 100, costUsd: 0.0001, unpricedRequests: 1, avgDurationMs: 300, avgTtftMs: 50 });
        expect(all.sessions[1]).toMatchObject({ parentSessionId: 'MAIN-42', errors: 1 });
        expect((await usage.sessions({ q: 'main' }, admin)).sessions.map(s => s.sessionId)).toEqual(['MAIN-42']);
        expect(await usage.sessions({ limit: 1, offset: 1 }, admin)).toMatchObject({ total: 2, sessions: [{ sessionId: 'sub-7' }] });
        await expect(usage.sessions({ limit: 0 }, admin)).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('session cost: breakdown by LLM/model/route, UNPRICED when a call had no price, NO_USAGE when nothing is visible', async () => {
        const usage = await setup();
        const cost = await usage.sessionCost('MAIN-42', admin);
        expect(cost).toMatchObject({ sessionId: 'MAIN-42', status: 'UNPRICED', costMicroUsd: 100, firstAt: '2026-11-20T10:01:00.000Z', lastAt: '2026-11-20T10:03:00.000Z' });
        expect(cost.totals).toMatchObject({ requests: 2, audioInputTokens: 300, audioOutputTokens: 500 });
        expect(cost.breakdown.map(b => b.route).sort()).toEqual(['llm.call', 'realtime.turn']);
        expect((await usage.sessionCost('nope', admin)).status).toBe('NO_USAGE');
        expect((await usage.sessionCost('MAIN-42', { origin: { username: 'other' } })).status).toBe('NO_USAGE'); // not visible
    });

    test('summary groups by errorCode / httpStatus', async () => {
        const usage = await setup();
        const s = await usage.summary({ groupBy: 'errorCode,httpStatus', status: 'error' }, admin);
        expect(s.rows).toEqual([expect.objectContaining({ errorCode: 'PROVIDER_ERROR', httpStatus: 502, errors: 1 })]);
        expect(UsageSummary.GROUP_FIELDS).toEqual(expect.arrayContaining(['errorCode', 'httpStatus']));
    });
});

describe('UsageRecord error details', () => {
    test('a failed call keeps its message (one line, masked, capped) and its protected content', () => {
        const ctx = new CallContext({ request: { llm: { id: 'OpenAI', model: 'gpt-4o' }, messages: [{ role: 'user', content: '<EMAIL_ADDRESS>' }] }, route: 'llm.call' });
        ctx.status = 'error';
        ctx.redactedRequest = ctx.request;
        ctx.error = Object.assign(new Error(`400 Invalid key sk-abcdef1234567890XYZ\n  at stack ${'x'.repeat(600)}`), { code: 'PROVIDER_REJECTED_REQUEST', httpStatus: 400 });
        const r = UsageRecord.fromContext(ctx, { captureContent: true });
        expect(r.errorMessage).toMatch(/^400 Invalid key sk-abcdef… at stack x+…$/);
        expect(r.errorMessage.length).toBeLessThanOrEqual(501);
        expect(r.content.request).toContain('<EMAIL_ADDRESS>');
        const blocked = new CallContext({ request: { messages: [] }, route: 'llm.call' });
        blocked.status = 'rejected';
        blocked.error = new Error('rate limited');
        expect(UsageRecord.fromContext(blocked, { captureContent: true }).content).toBeNull(); // never reached Secure Data
    });
});
