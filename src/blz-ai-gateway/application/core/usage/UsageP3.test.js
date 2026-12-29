// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// P3 gaps against ai-gateway (#36 and dated-model prices).
const UsageService = require('./UsageService');
const UsageQuery = require('./UsageQuery');
const UsageRecord = require('./UsageRecord');
const CallContext = require('../llm/CallContext');
const DataUriRedactor = require('../../helper/DataUriRedactor');
const PriceCatalog = require('../finops/PriceCatalog');
const LlmProvider = require('../LlmProvider');
const BeesionLegacy = require('../../../infraestructure/input/aiGateway/legacy/BeesionLegacy');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

const admin = { origin: { username: 'boss', roles: ['admin'] } };
const rec = (id, status, sessionId) => ({ id, timestamp: `2026-11-20T10:00:0${id}.000Z`, username: 'ana', status, sessionId, inputTokens: 1, outputTokens: 1 });

describe('request log filters (#30)', () => {
    test('status with several values, session id prefix, total on demand', async () => {
        const repository = new MemoryUsageRepository();
        await repository.append([rec('1', 'ok', 'MAIN-1'), rec('2', 'error', 'MAIN-1'), rec('3', 'rejected', 'SUB-2'), rec('4', 'ok', 'MAIN-3')]);
        const usage = new UsageService({ repository, flushMs: 0, adminRoles: ['admin'] });
        expect((await usage.list({ status: 'error,rejected' }, admin)).records.map(r => r.id).sort()).toEqual(['2', '3']);
        expect((await usage.list({ sessionIdPrefix: 'MAIN-' }, admin)).records.map(r => r.id).sort()).toEqual(['1', '2', '4']);
        const page = await usage.list({ sessionIdPrefix: 'MAIN-', limit: 1, withTotal: 'true' }, admin);
        expect([page.records.length, page.total]).toEqual([1, 3]);
        expect((await usage.summary({ status: 'error,rejected', groupBy: '' }, admin)).rows[0].requests).toBe(2);
        expect(() => UsageQuery.normalize({ status: 'ok,weird' })).toThrow(/status/);
    });
});

describe('data URIs in recorded content (#29)', () => {
    test('attachments become a short note before the length cap', () => {
        const big = Buffer.alloc(30000, 1).toString('base64');
        expect(DataUriRedactor.redact(`mira data:image/png;base64,${big} esto`)).toBe('mira [data omitted: image/png, ~30000 bytes] esto');
        const ctx = new CallContext({ request: { messages: [] }, route: 'llm.call' });
        ctx.status = 'ok';
        ctx.redactedRequest = { messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${big}` } }] }] };
        const content = UsageRecord.fromContext(ctx, { captureContent: true }).content.request;
        expect(content).toContain('describe');
        expect(content).toContain('[data omitted: image/jpeg');
        expect(content.length).toBeLessThan(500);
    });
});

describe('resilience config (#31)', () => {
    test('the breaker and local limiter settings are part of the status', () => {
        expect(new LlmProvider().resilienceStatus().config).toMatchObject({ circuitBreaker: { enabled: true, failureThreshold: expect.any(Number), cooldownMs: expect.any(Number) }, localRateLimit: { rpm: expect.any(Number) } });
    });
});

describe('legacy details (#36) and dated models', () => {
    const cfg = BeesionLegacy.normalize({ enabled: true, providers: { openai: { llm: 'OpenAI', chat: 'gpt-4o' } } });
    test('developer role → system; a tool schema without type is an object schema', () => {
        const { request } = BeesionLegacy.toCompletion(cfg, undefined, {
            messages: [{ role: 'developer', content: 'be brief' }, { role: 'user', content: 'hola' }],
            tools: [{ name: 'f', inputSchema: { properties: { a: { type: 'string' } } } }, { name: 'g' }],
        });
        expect(request.messages[0]).toEqual({ role: 'system', content: 'be brief' });
        expect(request.tools[0].function.parameters).toEqual({ type: 'object', properties: { a: { type: 'string' } } });
        expect(request.tools[1].function.parameters).toEqual({ type: 'object', properties: {} });
    });

    test('a dated snapshot without its own price takes its base model\'s', () => {
        expect(PriceCatalog.baseModel('gpt-4o-2024-11-20')).toBe('gpt-4o');
        expect(PriceCatalog.baseModel('gemini-2.5-flash-001')).toBe('gemini-2.5-flash');
        expect(PriceCatalog.baseModel('gpt-4o')).toBeNull();
        const p = new LlmProvider();
        p.register({ id: 'OpenAI', card: { id: 'OpenAI', models: [{ id: 'gpt-4o', default: true, price: { input: 2.5, output: 10 } }] }, send: async () => ({}) });
        const catalog = new PriceCatalog({ llmProvider: p });
        expect(catalog.priceFor('OpenAI', 'gpt-4o-2024-11-20')).toMatchObject({ price: { input: 2.5 } });
        expect(catalog.priceFor('OpenAI', 'gpt-4.1-2025-04-14')).toBeNull();
    });
});
