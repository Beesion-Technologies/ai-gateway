// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// FinOps wiring — same config shape as every other usecase.
const GatewayFactory = require('./GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;
const MemoryCounterStore = require('../output/repository/counter/MemoryCounterStore');
const RedisCounterStore = require('../output/repository/counter/RedisCounterStore');

const factory = (cfg = {}) => new GatewayFactory({ config: cfg, helpers: Helpers });
const limit = { id: 'q', scope: { type: 'global' }, metric: 'requests', window: 'day', limit: 10 };

describe('GatewayFactory.buildLimitService', () => {
    beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('no limits and no usecase → null (admission stage not installed)', async () => {
        expect(await factory().buildLimitService()).toBeNull();
    });

    test('config limits only → in-memory definitions and counters (with a warning)', async () => {
        const service = await factory({ finops: { limits: [limit] } }).buildLimitService();
        expect((await service.list()).map(l => l.id)).toEqual(['q']);
        expect(service.counterStore).toBeInstanceOf(MemoryCounterStore);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('finopsCounter not configured'));
    });

    test('finopsCounter redis requires prefix and uses it for the keys', async () => {
        await expect(factory({ finops: { limits: [limit] }, persistence: { usecases: { finopsCounter: { adapter: 'redis' } } } }).buildLimitService())
            .rejects.toThrow(/requires prefix/);
        const gf = factory({ finops: { limits: [limit] }, persistence: { usecases: { finopsCounter: { adapter: 'redis', prefix: 'lab:gw:finops:' } }, connections: { redis: { host: '127.0.0.1', port: 1 } } } });
        gf.register('finopsCounter', 'redis', () => new MemoryCounterStore()); // no real Redis in unit tests
        const service = await gf.buildLimitService();
        expect(service.counterKey(await service.get('q'), '*', Date.parse('2026-11-19T00:00:00Z')).key).toBe('lab:gw:finops:lim:q:*:20261119');
        expect(RedisCounterStore).toBeDefined();
    });

    test('finopsLimit mongodb requires collection; invalid config limits fail the build', async () => {
        await expect(factory({ persistence: { usecases: { finopsLimit: { adapter: 'mongodb' } } } }).buildLimitService()).rejects.toThrow(/requires collection/);
        await expect(factory({ finops: { limits: [{ id: 'bad' }] } }).buildLimitService()).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
        await expect(factory({ finops: { limits: 'nope' } }).buildLimitService()).rejects.toThrow(/must be a list/);
    });
});

describe('GatewayFactory.buildToolLimits', () => {
    const MemoryTokenBucketStore = require('../output/repository/ratelimit/MemoryTokenBucketStore');
    beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => jest.restoreAllMocks());

    test('no rules → null', () => {
        expect(factory().buildToolLimits()).toBeNull();
    });

    test('rate and quota rules get the shared bucket and counter stores (same instances as LLM limits)', async () => {
        const gf = factory({
            rateLimits: { rules: [{ scope: 'user', rpm: 5 }] },
            finops: { limits: [limit] },
            toolLimits: { failMode: 'closed', rules: [{ tools: ['crm__*'], scope: 'user', rpm: 30 }, { tools: ['sms__send'], scope: 'tenant', limit: 100, window: 'day' }] },
        });
        const tools = gf.buildToolLimits();
        expect(tools.rules.map(r => r.kind)).toEqual(['rate', 'quota']);
        expect(tools.failMode).toBe('closed');
        expect(tools.bucketStore).toBeInstanceOf(MemoryTokenBucketStore);
        expect(tools.bucketStore).toBe(gf.buildRateLimits().bucketStore);
        expect(tools.counterStore).toBe((await gf.buildLimitService()).counterStore);
    });

    test('an invalid rule fails the build', () => {
        expect(() => factory({ toolLimits: { rules: [{ scope: 'user' }] } }).buildToolLimits()).toThrow(/toolLimits/);
    });
});
