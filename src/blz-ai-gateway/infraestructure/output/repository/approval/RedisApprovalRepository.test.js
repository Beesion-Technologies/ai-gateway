// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// RedisApprovalRepository goes through BlzRedis with the connection config it is
// given (like the other Redis repositories). It used to expect a raw client set
// via `.Connection`, which the gateway never assigned, so every call failed with
// "Cannot read properties of null (reading 'sMembers')".
jest.mock('@beesionllc/commons', () => {
    // Only BlzRedis is replaced; every other export is the real one.
    const actual = jest.requireActual('@beesionllc/commons');
    const BlzRedis = (() => {
        const strings = new Map();
        const hashes = new Map();
        const calls = [];
        const track = (name, fn) => (connection, ...args) => { calls.push({ name, connection }); return fn(...args); };
        return {
            _strings: strings,
            _hashes: hashes,
            _calls: calls,
            _reset() { strings.clear(); hashes.clear(); calls.length = 0; },
            redisSetex: track('setex', async (key, _ttl, value) => { strings.set(key, value); return 'OK'; }),
            redisGet: track('get', async (key) => strings.get(key) ?? null),
            redisDel: track('del', async (key) => { strings.delete(key); hashes.delete(key); return 1; }),
            redisExpire: track('expire', async () => 1),
            redisKeys: track('keys', async (pattern) => {
                const prefix = pattern.replace(/\*$/, '');
                return [...strings.keys(), ...hashes.keys()].filter(k => k.startsWith(prefix));
            }),
            redisHset: track('hset', async (key, field, value) => {
                if (!hashes.has(key)) hashes.set(key, new Map());
                hashes.get(key).set(field, value);
                return 1;
            }),
            redisHdel: track('hdel', async (key, field) => { hashes.get(key)?.delete(field); return 1; }),
            redisHkeys: track('hkeys', async (key) => [...(hashes.get(key)?.keys() ?? [])]),
        };
    })();
    return new Proxy(actual, { get: (target, key) => (key === 'BlzRedis' ? BlzRedis : target[key]) });
});

const BlzRedis = require('@beesionllc/commons').BlzRedis;
const RedisApprovalRepository = require('./RedisApprovalRepository');
const GatewayFactory = require('../../../build/GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;

const connection = { host: 'redis', port: 6379 };
const approval = (id, extra = {}) => ({ id, taskId: `task-${id}`, approvedBy: 'supervisor', agentName: 'a', ...extra });

beforeEach(() => BlzRedis._reset());

describe('RedisApprovalRepository', () => {
    test('requires a prefix', () => {
        expect(() => new RedisApprovalRepository(connection)).toThrow('prefix is required');
    });

    test('save → get → listPending → update removes it from pending', async () => {
        const repo = new RedisApprovalRepository(connection, 'gw:approvals:');
        const saved = await repo.save(approval('1'));
        expect(saved.status).toBe('pending');

        expect(await repo.get('1')).toMatchObject({ id: '1', status: 'pending' });
        expect((await repo.listPending('supervisor')).map(a => a.id)).toEqual(['1']);
        expect(await repo.listPending('someone-else')).toEqual([]);

        const updated = await repo.update('1', { status: 'approved', reviewedBy: 'boss' });
        expect(updated).toMatchObject({ status: 'approved', reviewedBy: 'boss' });
        expect(await repo.listPending('supervisor')).toEqual([]);
        expect(await repo.get('1')).toMatchObject({ status: 'approved' });
    });

    test('every call uses the connection config it was given', async () => {
        const repo = new RedisApprovalRepository(connection, 'gw:approvals:');
        await repo.save(approval('1'));
        await repo.listPending('supervisor');
        expect(BlzRedis._calls.length).toBeGreaterThan(0);
        expect(BlzRedis._calls.every(c => c.connection === connection)).toBe(true);
    });

    test('Connection replaces the connection config (AiGateway.setPersistConnections)', async () => {
        const repo = new RedisApprovalRepository(undefined, 'gw:approvals:');
        const other = { host: 'other' };
        repo.Connection = other;
        await repo.listPending('supervisor');
        expect(BlzRedis._calls.every(c => c.connection === other)).toBe(true);
    });

    test('getByTaskId skips the pending index hashes that share the prefix', async () => {
        const repo = new RedisApprovalRepository(connection, 'gw:approvals:');
        await repo.save(approval('1'));
        await repo.save(approval('2'));
        expect(await repo.getByTaskId('task-2')).toMatchObject({ id: '2' });
        await repo.update('2', { status: 'rejected' });
        expect(await repo.getByTaskId('task-2')).toBeNull();
    });

    test('delete removes the document and its pending entry', async () => {
        const repo = new RedisApprovalRepository(connection, 'gw:approvals:');
        await repo.save(approval('1'));
        await repo.delete('1');
        expect(await repo.get('1')).toBeNull();
        expect(await repo.listPending('supervisor')).toEqual([]);
    });

    test('update of an unknown approval throws', async () => {
        const repo = new RedisApprovalRepository(connection, 'gw:approvals:');
        await expect(repo.update('nope', { status: 'approved' })).rejects.toThrow('Approval "nope" not found');
    });
});

describe('GatewayFactory.buildApproval (redis)', () => {
    test('passes persistence.connections.redis to the repository', async () => {
        const redis = { host: 'redis.example', port: 6379, password: 'x' };
        const factory = new GatewayFactory({
            config: {
                security: { apiKeyEncryptionSecret: 'x'.repeat(32) },
                persistence: {
                    connections: { redis },
                    usecases: { approval: { adapter: 'redis', prefix: 'gw:approvals:' } },
                },
            },
            helpers: Helpers,
        });
        const repo = factory.buildApproval();
        expect(repo).toBeInstanceOf(RedisApprovalRepository);

        await repo.listPending('supervisor');
        expect(BlzRedis._calls.length).toBeGreaterThan(0);
        for (const c of BlzRedis._calls) expect(c.connection).toMatchObject(redis);
        expect(BlzRedis._calls[0].connection.poolMax).toBeGreaterThan(1); // not one connection for every request
    });
});
