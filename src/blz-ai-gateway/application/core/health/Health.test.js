// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const HealthService = require('./HealthService');
const HealthChecks = require('../../../infraestructure/build/HealthChecks');

describe('HealthService', () => {
    test('ready: critical failure → down/503; non-critical → degraded/200; timeouts; cached', async () => {
        let now = 0;
        let mongoUp = true;
        const svc = new HealthService({ timeoutMs: 50, cacheMs: 5000, now: () => now, checks: [
            { name: 'mongodb', critical: true, check: async () => { if (!mongoUp) throw new Error('connection refused'); } },
            { name: 'qdrant', critical: false, check: async () => { throw new Error('down'); } },
            { name: 'slow', critical: false, check: () => new Promise(() => {}) },
        ] });
        let r = await svc.ready();
        expect(r).toMatchObject({ status: 'degraded', httpStatus: 200 });
        expect(r.checks.find(c => c.name === 'slow').error).toMatch(/timeout/);
        mongoUp = false;
        expect((await svc.ready()).status).toBe('degraded'); // cached
        now = 6000;
        r = await svc.ready();
        expect(r).toMatchObject({ status: 'down', httpStatus: 503 });
        expect(r.checks.find(c => c.name === 'mongodb')).toMatchObject({ ok: false, critical: true, error: 'connection refused' });
        expect(svc.live()).toMatchObject({ status: 'ok' });
        expect((await new HealthService().ready())).toMatchObject({ status: 'ok', httpStatus: 200, checks: [] });
    });
});

describe('HealthChecks.fromConfig', () => {
    test('one check per dependency actually used, with the right criticality', async () => {
        const calls = [];
        const http = { get: async (url) => { calls.push(url); return { status: 200 }; } };
        const cfg = {
            persistence: {
                connections: { mongodb: { url: 'mongodb://m' }, redis: { host: 'r' }, clickhouse: { url: 'http://ch:8123/' }, qdrant: { url: 'http://q:6333' }, openbao: { url: 'http://bao:8200' } },
                usecases: { authorization: { adapter: 'mongodb' }, rateLimit: { adapter: 'redis' }, usage: { adapter: 'clickhouse' }, semanticCache: { adapter: 'qdrant' } },
            },
            cache: { semantic: { enabled: true } },
            security: { secrets: { provider: 'openbao' } },
            guardrails: { policies: { strict: { failMode: 'closed', detectors: [{ name: 'inj', type: 'hf-classifier', url: 'tei' }] } } },
        };
        const mongo = { mongodbConnectionHealthCheck: async () => ({ status: 'ok' }) };
        const redis = { ping: async () => 'PONG' };
        const checks = HealthChecks.fromConfig(cfg, { http, mongo, redisClientFactory: () => redis, endpointOf: () => 'http://tei:80' });
        expect(checks.map(c => [c.name, c.critical])).toEqual([
            ['mongodb', true], ['redis', true], ['clickhouse', false], ['qdrant', false], ['openbao', true], ['detector:inj', true],
        ]);
        for (const c of checks) await c.check();
        expect(calls).toEqual(['http://ch:8123/ping', 'http://q:6333/readyz', 'http://bao:8200/v1/sys/health', 'http://tei:80/health']);
    });

    test('connections that no usecase uses are not checked; a failing Mongo check throws its message', async () => {
        expect(HealthChecks.fromConfig({ persistence: { connections: { mongodb: {}, redis: {} }, usecases: { usage: { adapter: 'memory' } } } })).toEqual([]);
        const [m] = HealthChecks.fromConfig({ persistence: { connections: { mongodb: {} }, usecases: { tenant: { adapter: 'mongodb' } } } },
            { mongo: { mongodbConnectionHealthCheck: async () => ({ status: 'error', message: 'timeout' }) } });
        await expect(m.check()).rejects.toThrow('timeout');
    });
});
