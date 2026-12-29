// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// health over HTTP, /admin/capabilities from a real
// build, and the ordered shutdown. Logs (pino) are covered by PinoLogger.test.js; metrics, traces,
// dashboards and alerts need the real observability stack.
const AiGatewayBuilder = require('./AiGatewayBuilder.js');
const GatewayFactory = require('./GatewayFactory.js');
const McpConnectionsConfigParser = require('./McpConnectionsConfigParser.js');
const AiGatewayHttpAdapter = require('../input/aiGateway/AiGatewayHttpAdapter.js');
const AiGateway = require('../../application/facade/AiGateway.js');
const HealthService = require('../../application/core/health/HealthService.js');
const UsageService = require('../../application/core/usage/UsageService.js');
const AuditService = require('../../application/core/audit/AuditService.js');
const MemoryUsageRepository = require('../output/repository/usage/MemoryUsageRepository.js');
const Helpers = require('@beesionllc/commons').Helpers;

let warnSpy, logSpy;
beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { warnSpy.mockRestore(); logSpy.mockRestore(); });

describe('Health over HTTP', () => {
    test('Health: public routes; Mongo down → 503 down, ClickHouse down → 200 degraded, live always 200', async () => {
        const state = { mongo: true, clickhouse: true };
        const health = new HealthService({ cacheMs: 0, checks: [
            { name: 'mongodb', critical: true, check: async () => { if (!state.mongo) throw new Error('connection refused'); } },
            { name: 'clickhouse', critical: false, check: async () => { if (!state.clickhouse) throw new Error('timeout'); } },
        ] });
        // every other route needs a key: the probes must not
        const auth = { authenticate: async (h) => (h['x-api-key'] === 'ok' ? { valid: true, principal: { sub: 'svc' } } : { valid: false, reason: 'Unauthorized' }) };
        const adapter = new AiGatewayHttpAdapter({ aiGateway: { health, getStatus: async () => ({}) }, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false });
        await adapter.start();
        const url = `http://127.0.0.1:${adapter._server.info.port}`;
        const get = async (path) => { const r = await fetch(`${url}${path}`); return { status: r.status, body: await r.json() }; };
        try {
            expect(await get('/health/ready')).toMatchObject({ status: 200, body: { status: 'ok' } });

            state.clickhouse = false;
            const degraded = await get('/health/ready');
            expect(degraded).toMatchObject({ status: 200, body: { status: 'degraded' } });
            expect(degraded.body.checks.find(c => c.name === 'clickhouse')).toMatchObject({ ok: false, critical: false });
            expect(degraded.body).not.toHaveProperty('httpStatus');

            state.mongo = false;
            const down = await get('/health/ready');
            expect(down).toMatchObject({ status: 503, body: { status: 'down' } });
            expect(down.body.checks.find(c => c.name === 'mongodb')).toMatchObject({ ok: false, critical: true, error: 'connection refused' });

            expect(await get('/health/live')).toMatchObject({ status: 200, body: { status: 'ok' } });
            expect((await fetch(`${url}/admin/capabilities`)).status).toBe(401); // the probes are the exception, not the rule
        } finally { await adapter.stop(); }
    });
});

class FakeAuthorizationRepository {
    constructor() { this.permissions = new Map(); this.roles = new Map(); }
    async getPermission(name) { return this.permissions.get(name) ?? null; }
    async getRole(name) { return this.roles.get(name) ?? null; }
    async savePermission(p) { this.permissions.set(p.name, p); return p; }
    async saveRole(r) { this.roles.set(r.name, r); return r; }
}

/** A real AiGatewayBuilder.build() with in-memory stores (same approach as AiGateway.integration.test.js). */
async function build(extra = {}) {
    const config = {
        ...extra,
        persistence: { usecases: {
            document: { adapter: 'memory' }, mcp: { adapter: 'memory' },
            trace: { adapter: 'memory', prefix: 'test:' }, approval: { adapter: 'memory', prefix: 'test:' },
            conversation: { adapter: 'memory', prefix: 'test' }, exchange: { adapter: 'memory', prefix: 'test' }, exchangeTrace: { adapter: 'memory', prefix: 'test' },
            ...(extra.persistence?.usecases ?? {}),
        } },
    };
    const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
    gf.buildAuthorizationRepository = () => new FakeAuthorizationRepository();
    return new AiGatewayBuilder().build({ factory: gf });
}

describe('Capacidades', () => {
    test('Capacidades: GET /admin/capabilities reflects what the config enables', async () => {
        const bare = await build();
        const off = await bare.adminCapabilities();
        try {
            expect(off).toMatchObject({
                tenants: false, accounts: false, usage: false, rateLimits: false, virtualModels: 0, conversationMemory: false,
                cache: { exact: false, semantic: false }, guardrails: null, runtimeConfig: false, networkAllowLists: false,
                secretsProvider: 'config', authAdapterEnforced: false, telemetry: { adapter: 'noop', prometheus: false },
            });
        } finally { await bare.close?.(); }

        const full = await build({
            security: { apiKeyEncryptionSecret: 'ops-secret', allowedCidrs: ['10.0.0.0/8'] },
            routing: { models: { smart: { targets: ['gpt-4o'] } } },
            rateLimits: { rules: [{ scope: 'user', rpm: 60 }] },
            cache: { rules: [{ enabled: true }] },
            guardrails: { policies: { base: { detectors: [{ name: 'b', type: 'builtin' }], rules: [{ category: 'prompt_injection', directions: ['input'], action: 'block' }] } }, default: 'base' },
            persistence: { usecases: {
                tenant: { adapter: 'memory' }, account: { adapter: 'memory' }, usage: { adapter: 'memory' },
                rateLimit: { adapter: 'memory' }, responseCache: { adapter: 'memory' }, conversationMemory: { adapter: 'memory' },
            } },
        });
        try {
            expect(await full.adminCapabilities()).toMatchObject({
                tenants: true, accounts: true, managedApiKeys: true, usage: true, rateLimits: true, virtualModels: 1,
                conversationMemory: true, cache: { exact: true, semantic: false },
                guardrails: { policies: ['base'], default: 'base' }, networkAllowLists: true,
            });
        } finally { await full.close?.(); }
    });
});

describe('Cierre ordenado', () => {
    class AiGatewayRealtimeAdapter { constructor(order) { this.order = order; } async stop() { this.order.push('realtime drained'); } }

    function gateway(order, { auditRepoClose } = {}) {
        const usageRepository = new MemoryUsageRepository();
        const usage = new UsageService({ repository: usageRepository, flushMs: 0 });
        const appended = [];
        const audit = new AuditService({ repository: { append: async (events) => { order.push('audit flushed'); appended.push(...events); }, close: auditRepoClose }, flushMs: 0 });
        const gw = Object.create(AiGateway.prototype);
        gw._transportAdapters = [new AiGatewayRealtimeAdapter(order)];
        gw.audit = audit;
        gw._usageService = usage;
        gw.telemetry = { flush: async () => order.push('telemetry flushed') };
        const origAppend = usageRepository.append.bind(usageRepository);
        usageRepository.append = async (records) => { order.push('usage flushed'); return origAppend(records); };
        return { gw, usage, usageRepository, audit, appended };
    }

    test('Cierre ordenado: SIGTERM drains voice first, then writes the buffered usage records and audit events', async () => {
        const order = [];
        const { gw, usage, usageRepository, audit, appended } = gateway(order);
        usage.record({ id: 'u1', username: 'ana', status: 'ok' });
        audit.record({ action: 'runtimeConfigSet', resource: 'rateLimits', metadata: { origin: { username: 'admin' } } });
        expect(usage.buffered).toBe(1);

        await gw.close();
        expect(order[0]).toBe('realtime drained');
        expect(order).toEqual(expect.arrayContaining(['usage flushed', 'audit flushed']));
        expect(order.at(-1)).toBe('telemetry flushed');
        expect((await usageRepository.query({})).records.map(r => r.id)).toEqual(['u1']);
        expect(appended).toEqual([expect.objectContaining({ action: 'runtimeConfigSet' })]);
        expect(usage.buffered).toBe(0);
    });

    // Regression: close() used to stop at the first failing step (an audit store already gone at
    // SIGTERM) and lose the usage records still buffered.
    test('Cierre ordenado: an audit store that fails to close does not lose the buffered usage records', async () => {
        const order = [];
        const { gw, usage, usageRepository } = gateway(order, { auditRepoClose: async () => { throw new Error('connection already closed'); } });
        usage.record({ id: 'u1', username: 'ana', status: 'ok' });
        await expect(gw.close()).rejects.toThrow(/connection already closed/); // still reported
        expect((await usageRepository.query({})).records.map(r => r.id)).toEqual(['u1']);
        expect(order).toContain('telemetry flushed');
    });
});
