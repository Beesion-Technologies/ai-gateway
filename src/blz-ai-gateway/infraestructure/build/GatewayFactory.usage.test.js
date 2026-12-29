// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// persistence.usecases.usage — same shape as every other usecase
// ({ adapter, collection|prefix, … }), connections in persistence.connections.
const GatewayFactory = require('./GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;
const MemoryUsageRepository = require('../output/repository/usage/MemoryUsageRepository');
const ClickHouseUsageRepository = require('../output/repository/usage/ClickHouseUsageRepository');

const factory = (persistence = {}, extra = {}) => new GatewayFactory({ config: { persistence, ...extra }, helpers: Helpers });

describe('GatewayFactory.buildUsageService', () => {
    beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    test('not configured → null (nothing recorded)', async () => {
        expect(await factory().buildUsageService()).toBeNull();
    });

    test('memory adapter, admin roles from security.usageAdminRoles, singleton', async () => {
        const gf = factory({ usecases: { usage: { adapter: 'memory', flushSeconds: 0 } } }, { security: { usageAdminRoles: ['ai-admin'] } });
        const service = await gf.buildUsageService();
        expect(service._repository).toBeInstanceOf(MemoryUsageRepository);
        expect(service._isAdmin({ origin: { roles: ['ai-admin'] } })).toBe(true);
        expect(await gf.buildUsageService()).toBe(service);
        await service.close();
    });

    test('mongodb / clickhouse require collection', async () => {
        await expect(factory({ usecases: { usage: { adapter: 'mongodb' } } }).buildUsageService()).rejects.toThrow(/requires collection/);
        await expect(factory({ usecases: { usage: { adapter: 'clickhouse' } } }).buildUsageService()).rejects.toThrow(/requires collection/);
    });

    test('clickhouse reads persistence.connections.clickhouse (a $VAR holding JSON, like mongodb/redis)', () => {
        process.env.TEST_CLICKHOUSE_CONNECTION = JSON.stringify({ url: 'http://ch:8123', database: 'bee_ai' });
        const gf = factory({
            usecases: { usage: { adapter: 'clickhouse', collection: 'GatewayUsage', retentionDays: 30 } },
            connections: { clickhouse: '$TEST_CLICKHOUSE_CONNECTION' },
        });
        const repo = gf._resolve('usage', 'clickhouse', gf._usecase('usage'));
        expect(repo).toBeInstanceOf(ClickHouseUsageRepository);
        expect(repo._table).toBe('bee_ai.GatewayUsage');
        expect(repo._retentionDays).toBe(30);
        delete process.env.TEST_CLICKHOUSE_CONNECTION;
    });

    test('unknown adapter lists the available ones', async () => {
        await expect(factory({ usecases: { usage: { adapter: 'oracle', collection: 'x' } } }).buildUsageService())
            .rejects.toThrow(/Available: memory, mongodb, clickhouse, messaging/);
    });

    test('messaging/kafka requires persistence.connections.kafka.brokers', async () => {
        await expect(factory({ usecases: { usage: { adapter: 'messaging', provider: 'kafka' } } }).buildUsageService())
            .rejects.toThrow(/connections.kafka.brokers/);
    });
});
