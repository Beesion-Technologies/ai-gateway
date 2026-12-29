// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const UsageTags = require('./UsageTags');
const UsageQuery = require('./UsageQuery');
const UsageRecord = require('./UsageRecord');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const admin = { origin: { username: 'svc', roles: ['analytics'] } };
const user = { origin: { username: 'ana', roles: ['agent'] } };

describe('UsageTags', () => {
    test('session and internal are taken off the request; internal only for the allowed roles', () => {
        const req = { llm: { model: 'm' }, messages: [], session: { sessionId: 'MAIN-1', parentSessionId: 'p' }, internal: true };
        const a = UsageTags.apply(req, admin, { internalRoles: ['analytics'] });
        expect(a).toEqual({ request: { llm: { model: 'm' }, messages: [] }, sessionId: 'MAIN-1', parentSessionId: 'p', internal: true });
        expect(UsageTags.apply(req, user, { internalRoles: ['analytics'] }).internal).toBe(false);
        expect(UsageTags.apply(req, admin).internal).toBe(false); // no roles configured: never
        const untouched = { messages: [] };
        expect(UsageTags.apply(untouched, user).request).toBe(untouched);
    });

    test('an invalid session is a 400', () => {
        expect(() => UsageTags.apply({ session: { sessionId: 'a b' } }, user)).toThrow(expect.objectContaining({ httpStatus: 400, code: 'INVALID_SESSION' }));
        expect(() => UsageTags.apply({ session: 'x' }, user)).toThrow(expect.objectContaining({ code: 'INVALID_SESSION' }));
        expect(() => UsageTags.apply({ session: { sessionId: 's', parentSessionId: 5 } }, user)).toThrow(expect.objectContaining({ code: 'INVALID_SESSION' }));
    });

    test('the pipeline puts them on the call context (and the usage record); the provider never sees them', () => {
        const pipeline = new LlmCallPipeline({ llmProvider: {}, apiKeyRepository: {} }).setUsageTags({ internalRoles: ['analytics'] });
        const ctx = pipeline._context({ llm: { id: 'OpenAI', model: 'gpt-4o' }, messages: [], session: { sessionId: 's-9' }, internal: true }, admin, { route: 'llm.call', stream: false });
        expect(ctx.request).not.toHaveProperty('session');
        expect(ctx.request).not.toHaveProperty('internal');
        ctx.status = 'ok';
        expect(UsageRecord.fromContext(ctx)).toMatchObject({ sessionId: 's-9', parentSessionId: null, internal: true });
    });

    test('usage queries filter by internal (false also matches records without the field)', async () => {
        expect(UsageQuery.normalize({ internal: 'false' }).internal).toBe(false);
        expect(() => UsageQuery.normalize({ internal: 'maybe' })).toThrow(/internal/);
        const repo = new MemoryUsageRepository();
        const base = { timestamp: new Date().toISOString(), status: 'ok', costMicroUsd: 10, inputTokens: 1, outputTokens: 1 };
        await repo.append([{ ...base, id: '1', internal: true }, { ...base, id: '2', internal: false }, { ...base, id: '3' }]);
        expect((await repo.query({ internal: 'false' })).records.map(r => r.id).sort()).toEqual(['2', '3']);
        expect((await repo.query({ internal: true })).records.map(r => r.id)).toEqual(['1']);
        expect((await repo.summarize({ internal: 'false' })).rows[0].requests).toBe(2);
    });
});
