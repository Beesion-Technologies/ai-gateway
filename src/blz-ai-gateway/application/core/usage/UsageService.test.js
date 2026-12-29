// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const UsageService = require('./UsageService');
const UsageStage = require('./UsageStage');
const UsageRecord = require('./UsageRecord');
const CallContext = require('../llm/CallContext');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const RequestContext = require('../../helper/RequestContext');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

function service(overrides = {}) {
    const repository = overrides.repository ?? new MemoryUsageRepository();
    return { repository, usage: new UsageService({ repository, flushMs: 0, ...overrides }) };
}

const REQUEST = { llm: { id: 'Claude', model: 'claude-sonnet-4-6' }, messages: [{ role: 'user', content: 'secret prompt' }] };
const RESPONSE = { stopReason: 'end_turn', message: 'secret answer', toolCalls: [], usage: { inputTokens: 7, outputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 1 }, latency: 5 };

describe('UsageRecord.fromContext', () => {
    test('builds a record without content unless asked', async () => {
        const ctx = new CallContext({ request: REQUEST, metadata: { origin: { username: 'jdoe', credentialId: 'ak_1' } }, route: 'llm.call', correlationId: 'c1' });
        ctx.response = RESPONSE; ctx.status = 'ok'; ctx.endedAt = ctx.startedAt + 12;
        ctx.redactedRequest = REQUEST; ctx.redactedResponse = RESPONSE;
        const rec = await RequestContext.run({ correlationId: 'c1', route: 'POST /v1/chat/completions', transport: 'http' }, async () => UsageRecord.fromContext(ctx));
        expect(rec).toMatchObject({
            correlationId: 'c1', route: 'llm.call', entrypoint: 'POST /v1/chat/completions', transport: 'http', username: 'jdoe', credentialId: 'ak_1',
            adapterId: 'Claude', model: 'claude-sonnet-4-6', inputTokens: 7, outputTokens: 3, cacheReadTokens: 1,
            status: 'ok', httpStatus: 200, durationMs: 12, content: null, costMicroUsd: null,
        });
        expect(JSON.stringify(rec)).not.toContain('secret');
        expect(UsageRecord.fromContext(ctx, { captureContent: true }).content.request).toContain('secret prompt');
    });
});

describe('UsageService', () => {
    beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('record() never writes on the call path; flush() writes in batches and enriches tenant/account', async () => {
        const accountService = { getByUsername: jest.fn(async () => ({ id: 'acc-1', tenantId: 'ten-1' })) };
        const { repository, usage } = service({ accountService, batchSize: 2 });
        const append = jest.spyOn(repository, 'append');
        usage.record({ id: '1', timestamp: 't', username: 'jdoe' });
        expect(append).not.toHaveBeenCalled();
        usage.record({ id: '2', timestamp: 't', username: 'jdoe' });
        usage.record({ id: '3', timestamp: 't', username: null });
        await usage.flush();
        expect(append).toHaveBeenCalledTimes(2);
        expect(append.mock.calls[0][0]).toHaveLength(2);
        expect(await repository.get('1')).toMatchObject({ accountId: 'acc-1', tenantId: 'ten-1' });
        expect((await repository.get('3')).accountId).toBeUndefined();
        expect(accountService.getByUsername).toHaveBeenCalledTimes(1); // cached
        expect(usage.buffered).toBe(0);
    });

    test('a failed write is retried on the next flush, then dropped', async () => {
        const repository = { append: jest.fn(async () => { throw new Error('db down'); }), readable: true };
        const telemetry = { recordMetric: jest.fn() };
        const { usage } = service({ repository, telemetry, maxRetries: 1 });
        usage.record({ id: '1' });
        await usage.flush();
        expect(usage.buffered).toBe(1);
        await usage.flush();
        expect(usage.buffered).toBe(0);
        expect(repository.append).toHaveBeenCalledTimes(2);
        expect(telemetry.recordMetric).toHaveBeenCalledWith('usage.dropped', 1, {});
    });

    test('drops the oldest records when the buffer is full', () => {
        const { usage } = service({ maxBuffered: 2, batchSize: 100 });
        usage.record({ id: '1' }); usage.record({ id: '2' }); usage.record({ id: '3' });
        expect(usage.buffered).toBe(2);
    });

    test('read access: own records only, unless an admin role', async () => {
        const { usage } = service({ adminRoles: ['ai-admin'] });
        usage.record({ id: 'a', timestamp: '2026-11-19T10:00:00.000Z', username: 'jdoe' });
        usage.record({ id: 'b', timestamp: '2026-11-19T11:00:00.000Z', username: 'other' });
        await usage.flush();

        const mine = await usage.list({ username: 'other' }, { origin: { username: 'jdoe', roles: [] } });
        expect(mine.records.map(r => r.id)).toEqual(['a']); // username forced to the caller's
        const all = await usage.list({}, { origin: { username: 'boss', roles: ['ai-admin'] } });
        expect(all.records).toHaveLength(2);

        await expect(usage.get('b', { origin: { username: 'jdoe', roles: [] } })).rejects.toMatchObject({ httpStatus: 404 });
        await expect(usage.get('b', { origin: { username: 'other', roles: [] } })).resolves.toMatchObject({ id: 'b' });
        await expect(usage.list({}, {})).rejects.toMatchObject({ httpStatus: 403 });
    });

    test('summary / mySummary / export: visibility, groupBy validation, CSV', async () => {
        const { usage } = service({ adminRoles: ['ai-admin'] });
        usage.record({ id: 'a', timestamp: '2026-11-19T10:00:00.000Z', username: 'jdoe', model: 'm1', status: 'ok', costMicroUsd: 1500000, inputTokens: 1 });
        usage.record({ id: 'b', timestamp: '2026-11-19T11:00:00.000Z', username: '=HYPERLINK("x")', model: 'm1', status: 'ok', costMicroUsd: 500000, inputTokens: 1 });
        await usage.flush();
        const admin = { origin: { username: 'boss', roles: ['ai-admin'] } };
        const user = { origin: { username: 'jdoe', roles: [] } };

        expect((await usage.summary({ groupBy: 'username' }, admin)).rows).toHaveLength(2);
        expect((await usage.summary({ groupBy: 'username' }, user)).rows.map(r => r.username)).toEqual(['jdoe']);
        expect((await usage.mySummary({ groupBy: 'model' }, admin)).rows).toEqual([]); // boss has no calls of their own
        await expect(usage.summary({ groupBy: 'password' }, admin)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(usage.summary({ groupBy: 'model,model' }, admin)).rejects.toMatchObject({ httpStatus: 400 });

        const csv = await usage.export({ format: 'csv', groupBy: 'username' }, admin);
        expect(csv.contentType).toMatch(/text\/csv/);
        const lines = csv.body.trim().split('\r\n');
        expect(lines[0]).toBe('username,requests,errors,aborted,inputTokens,outputTokens,cacheWriteTokens,cacheReadTokens,costMicroUsd,unpricedRequests,costUsd,audioSeconds,audioInputTokens,audioOutputTokens,avgDurationMs,avgTtftMs,firstAt,lastAt,costNanoUsd');
        expect(lines[1].startsWith('jdoe,1,0,0,1,0,0,0,1500000,0,1.5,0,0,0,')).toBe(true);
        expect(lines[2].startsWith(`"'=HYPERLINK(""x"")"`)).toBe(true); // formula neutralized + quoted
        await expect(usage.export({ format: 'xml' }, admin)).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('accumulated(): the user and the API key, written and unwritten records, each counted once', async () => {
        const { usage } = service();
        const rec = (id, username, credentialId, costMicroUsd, status = 'ok') => ({ id, timestamp: '2026-12-04T10:00:00Z', username, credentialId, costMicroUsd, status, inputTokens: 10, outputTokens: 5 });
        usage.record(rec('1', 'jdoe', 'ak_a', 1000));
        usage.record(rec('2', 'jdoe', 'ak_b', 2000));
        usage.record(rec('3', 'other', 'ak_c', 9000));
        await usage.flush();
        usage.record(rec('4', 'jdoe', 'ak_a', 500));      // the call just made: still buffered
        usage.record(rec('5', 'jdoe', 'ak_a', null));     // a model without a price

        const acc = await usage.accumulated({ username: 'jdoe', credentialId: 'ak_a' });
        expect(acc.user).toEqual({ requests: 4, costNanoUsd: 3500000, costMicroUsd: 3500, costUsd: 0.0035, unpricedRequests: 1, inputTokens: 40, outputTokens: 20 });
        expect(acc.apiKey).toEqual({ requests: 3, costNanoUsd: 1500000, costMicroUsd: 1500, costUsd: 0.0015, unpricedRequests: 1, inputTokens: 30, outputTokens: 15 });

        await usage.flush(); // once written, the same totals
        expect(await usage.accumulated({ username: 'jdoe', credentialId: 'ak_a' })).toEqual(acc);
        expect((await usage.accumulated({ username: 'jdoe' })).apiKey).toBeNull();
        expect(await usage.accumulated({})).toBeNull();
    });

    test('accumulated(): a batch being written counts once', async () => {
        const repository = new MemoryUsageRepository();
        let release;
        const append = repository.append.bind(repository);
        jest.spyOn(repository, 'append').mockImplementation(async (records) => { await new Promise(r => { release = r; }); return append(records); });
        const { usage } = service({ repository });
        usage.record({ id: '1', timestamp: 't', username: 'jdoe', credentialId: 'ak_a', costMicroUsd: 700, status: 'ok' });
        const flushing = usage.flush();
        await new Promise(r => setImmediate(r));
        expect((await usage.accumulated({ username: 'jdoe', credentialId: 'ak_a' })).apiKey.costMicroUsd).toBe(700);
        release();
        await flushing;
        expect((await usage.accumulated({ username: 'jdoe', credentialId: 'ak_a' })).apiKey.costMicroUsd).toBe(700);
    });

    test('a write-only repository answers 501 on reads', async () => {
        const { usage } = service({ repository: { readable: false, append: jest.fn() } });
        await expect(usage.list({}, { origin: { username: 'x' } })).rejects.toMatchObject({ httpStatus: 501 });
    });
});

describe('UsageStage in LlmCallPipeline', () => {
    function pipelineWith(usage, send) {
        return new LlmCallPipeline({
            llmProvider: { send, stream: jest.fn() },
            apiKeyRepository: { getApiKey: jest.fn(async () => 'k') },
            stages: [new UsageStage(usage)],
        });
    }

    test('one record per successful call, status ok', async () => {
        const { repository, usage } = service();
        await pipelineWith(usage, jest.fn(async () => ({ ...RESPONSE }))).execute(REQUEST, { origin: { username: 'jdoe' } });
        await usage.flush();
        const { records } = await repository.query({});
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ status: 'ok', username: 'jdoe', inputTokens: 7 });
    });

    test('failures are recorded as error (5xx) or rejected (4xx)', async () => {
        const { repository, usage } = service();
        const fail = (status) => jest.fn(async () => { throw Object.assign(new Error('x'), { httpStatus: status, code: `E${status}` }); });
        await expect(pipelineWith(usage, fail(503)).execute(REQUEST)).rejects.toThrow();
        await expect(pipelineWith(usage, fail(429)).execute(REQUEST)).rejects.toThrow();
        await new Promise(r => setImmediate(r));
        await usage.flush();
        const statuses = (await repository.query({})).records.map(r => `${r.status}:${r.httpStatus}:${r.errorCode}`).sort();
        expect(statuses).toEqual(['error:503:E503', 'rejected:429:E429']);
    });
});
