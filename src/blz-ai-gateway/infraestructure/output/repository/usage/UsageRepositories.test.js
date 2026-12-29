// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MemoryUsageRepository = require('./MemoryUsageRepository');
const ClickHouseUsageRepository = require('./ClickHouseUsageRepository');
const MessagingUsageRepository = require('./MessagingUsageRepository');
const { describeUsageRepositoryContract, record } = require('./UsageRepository.contract');

describeUsageRepositoryContract('MemoryUsageRepository', () => new MemoryUsageRepository());

describe('MemoryUsageRepository', () => {
    test('keeps at most maxRecords, dropping the oldest', async () => {
        const repo = new MemoryUsageRepository({ maxRecords: 2 });
        await repo.append([record({ id: 'a' }), record({ id: 'b' }), record({ id: 'c' })]);
        expect(repo.size).toBe(2);
        expect(await repo.get('a')).toBeNull();
    });
});

describe('ClickHouseUsageRepository', () => {
    function fakeHttp(responses = []) {
        const calls = [];
        return { calls, post: jest.fn(async (url, body, cfg) => { calls.push({ url, body, params: cfg.params, headers: cfg.headers }); return responses.shift() ?? { data: { data: [] } }; }) };
    }
    const connection = { url: 'http://ch:8123/', database: 'bee_ai', username: 'u', password: 'p' };

    test('validates connection, table and identifiers', () => {
        expect(() => new ClickHouseUsageRepository({}, 'T')).toThrow(/url is required/);
        expect(() => new ClickHouseUsageRepository(connection)).toThrow(/collection/);
        expect(() => new ClickHouseUsageRepository(connection, 'bad-name; DROP')).toThrow(/invalid table/);
        expect(() => new ClickHouseUsageRepository({ ...connection, database: 'x y' }, 'T')).toThrow(/invalid database/);
    });

    test('init() creates the table with TTL; credentials go as headers', async () => {
        const http = fakeHttp();
        await new ClickHouseUsageRepository(connection, 'GatewayUsage', { retentionDays: 30, http }).init();
        expect(http.calls[0].url).toBe('http://ch:8123/');
        expect(http.calls[0].body).toContain('CREATE TABLE IF NOT EXISTS bee_ai.GatewayUsage');
        expect(http.calls[0].body).toContain('INTERVAL 30 DAY');
        expect(http.calls[0].headers).toMatchObject({ 'X-ClickHouse-User': 'u', 'X-ClickHouse-Key': 'p' });
    });

    test('init() adds the columns introduced later to tables created before them', async () => {
        const http = fakeHttp();
        await new ClickHouseUsageRepository(connection, 'T', { http }).init();
        expect(http.calls.slice(1).map(c => c.body)).toEqual([
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS audio_seconds Nullable(Float64)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS images Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS prompt_name Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS prompt_version Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS experiment Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS variant Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS region Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS session_id Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS parent_session_id Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS characters Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS audio_input_tokens Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS audio_output_tokens Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS is_internal Bool',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS reasoning_tokens Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS error_message Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS image_input_tokens Nullable(UInt32)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS provider_session_id Nullable(String)',
            'ALTER TABLE bee_ai.T ADD COLUMN IF NOT EXISTS cost_nano_usd Nullable(Int64)',
        ]);
    });

    test('append() sends JSONEachRow with snake_case columns and defaults for nulls', async () => {
        const http = fakeHttp();
        const repo = new ClickHouseUsageRepository(connection, 'T', { http });
        await repo.append([record({ id: 'x', ttftMs: null, tenantId: null, content: { request: 'q', response: 'a' } })]);
        expect(http.calls[0].params.query).toBe('INSERT INTO bee_ai.T FORMAT JSONEachRow');
        const row = JSON.parse(http.calls[0].body);
        expect(row).toMatchObject({ id: 'x', username: 'jdoe', input_tokens: 10, ttft_ms: null, tenant_id: '', content_request: 'q', content_response: 'a' });
    });

    test('query() binds every value as a parameter (no SQL built from input)', async () => {
        const http = fakeHttp([{ data: { data: [] } }]);
        await new ClickHouseUsageRepository(connection, 'T', { http }).query({ username: "x' OR 1=1 --", from: '2026-11-01T00:00:00Z', limit: 5 });
        const { body, params } = http.calls[0];
        expect(body).not.toContain('OR 1=1');
        expect(body).toContain('username = {username:String}');
        expect(body).toContain('LIMIT 6');
        expect(params.param_username).toBe("x' OR 1=1 --");
        expect(params.param_from).toBe('2026-11-01T00:00:00.000Z');
    });

    test('maps rows back to records and pages with a cursor', async () => {
        const row = (id) => ({ id, timestamp: '2026-11-19T10:00:00.000Z', username: 'jdoe', input_tokens: 10, cost_micro_usd: '1234', tenant_id: '', content_request: null, content_response: null });
        const http = fakeHttp([{ data: { data: [row('3'), row('2'), row('1')] } }]);
        const page = await new ClickHouseUsageRepository(connection, 'T', { http }).query({ limit: 2 });
        expect(page.records.map(r => r.id)).toEqual(['3', '2']);
        expect(page.records[0]).toMatchObject({ username: 'jdoe', inputTokens: 10, costMicroUsd: 1234, tenantId: null, content: null });
        expect(page.nextCursor).toEqual(expect.any(String));
    });

    test('summarize() groups in SQL with bound filters and maps the 64-bit sums', async () => {
        const http = fakeHttp([{ data: { data: [{ tenantId: 't1', month: '2026-11', requests: '3', errors: '0', aborted: '0', inputTokens: '30', outputTokens: '3', cacheWriteTokens: '0', cacheReadTokens: '0', costNanoUsd: '400000', unpricedRequests: '1' }] } }]);
        const out = await new ClickHouseUsageRepository(connection, 'T', { http }).summarize({ groupBy: ['tenantId', 'month'], username: "o'brien", from: null, to: null });
        const { body, params } = http.calls[0];
        expect(body).toContain('tenant_id AS tenantId');
        expect(body).toContain("formatDateTime(timestamp, '%Y-%m', 'UTC') AS month");
        expect(body).toContain('GROUP BY tenantId, month');
        expect(body).toContain('username = {username:String}');
        expect(body).not.toContain("o'brien");
        expect(params.param_username).toBe("o'brien");
        expect(out.rows).toMatchObject([{ tenantId: 't1', month: '2026-11', requests: 3, errors: 0, aborted: 0, inputTokens: 30, outputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 0, costMicroUsd: 400, costNanoUsd: 400000, unpricedRequests: 1 }]);
    });

    test('errors carry ClickHouse\'s message', async () => {
        const http = { post: jest.fn(async () => { throw Object.assign(new Error('400'), { response: { status: 400, data: 'Code: 60. Table does not exist' } }); }) };
        await expect(new ClickHouseUsageRepository(connection, 'T', { http }).append([record()])).rejects.toThrow(/Table does not exist/);
    });
});

describe('MongoDbUsageRepository.summarize', () => {
    test('builds a $match/$group/$project pipeline (day bucket from the ISO timestamp)', async () => {
        jest.resetModules();
        const aggregate = jest.fn(async () => [{ day: '2026-11-19', requests: 2, errors: 0, aborted: 0, inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, costNanoUsd: 5000, unpricedRequests: 0 }]);
        jest.doMock('@beesionllc/commons', () => {
            const actual = jest.requireActual('@beesionllc/commons');
            const BlzMongodb = { mongodbAggregate: aggregate };
            return new Proxy(actual, { get: (target, key) => (key === 'BlzMongodb' ? BlzMongodb : target[key]) });
        });
        const Repo = require('./MongoDbUsageRepository');
        const out = await new Repo({}, 'Usage').summarize({ groupBy: ['day'], tenantId: 't1', from: '2026-11-01T00:00:00.000Z', to: null });
        const [, collection, pipeline] = aggregate.mock.calls[0];
        expect(collection).toBe('Usage');
        expect(pipeline[0].$match).toEqual({ timestamp: { $gte: '2026-11-01T00:00:00.000Z' }, tenantId: { $eq: 't1' } });
        expect(pipeline[1].$group._id).toEqual({ day: { $substrBytes: ['$timestamp', 0, 10] } });
        expect(out.rows[0]).toMatchObject({ day: '2026-11-19', requests: 2, costMicroUsd: 5, costNanoUsd: 5000 });
        jest.dontMock('@beesionllc/commons');
    });
});

describe('MessagingUsageRepository', () => {
    test('connects once and publishes each batch; not readable', async () => {
        const provider = { connect: jest.fn(async () => {}), publish: jest.fn(async () => {}) };
        const repo = new MessagingUsageRepository({ messageProvider: provider, topic: 'usage' });
        await repo.append([record()]);
        await repo.append([record(), record()]);
        await repo.append([]);
        expect(provider.connect).toHaveBeenCalledTimes(1);
        expect(provider.publish).toHaveBeenCalledTimes(2);
        expect(provider.publish.mock.calls[1][0]).toBe('usage');
        expect(provider.publish.mock.calls[1][1].records).toHaveLength(2);
        expect(repo.readable).toBe(false);
        await expect(repo.query({})).rejects.toMatchObject({ httpStatus: 501 });
    });
});
