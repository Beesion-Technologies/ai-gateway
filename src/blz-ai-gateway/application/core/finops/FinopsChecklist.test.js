// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// what the unit level can check of each row, end to end
// through LlmCallPipeline + CostStage + AdmissionStage + UsageStage and the HTTP price routes.
// Rows already covered elsewhere (PriceCatalog, PriceRetire, Limits, UsageP3) are not repeated here.
const PriceCatalog = require('./PriceCatalog');
const CostStage = require('./CostStage');
const AdmissionStage = require('./AdmissionStage');
const LimitService = require('./LimitService');
const LlmCallPipeline = require('../llm/LlmCallPipeline');
const LlmProvider = require('../LlmProvider');
const UsageService = require('../usage/UsageService');
const UsageStage = require('../usage/UsageStage');
const CallerDirectory = require('../../helper/CallerDirectory');
const AiGateway = require('../../facade/AiGateway');
const AiGatewayHttpAdapter = require('../../../infraestructure/input/aiGateway/AiGatewayHttpAdapter');
const MemoryPriceRepository = require('../../../infraestructure/output/repository/price/MemoryPriceRepository');
const MemoryLimitRepository = require('../../../infraestructure/output/repository/limit/MemoryLimitRepository');
const MemoryCounterStore = require('../../../infraestructure/output/repository/counter/MemoryCounterStore');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

const DAY = 24 * 3600 * 1000;
const T0 = Date.parse('2026-11-26T12:00:00Z');

function provider() {
    const p = new LlmProvider();
    p.register({
        id: 'OpenAI',
        card: { models: [{ id: 'gpt-4o', default: true, price: { input: 2.5, output: 10 } }, { id: 'gpt-4o-mini', price: { input: 0.15, output: 0.6 } }] },
        send: jest.fn(async (_k, req) => ({ message: `ok ${req.llm.model}`, toolCalls: [], stopReason: 'end_turn', latency: 1, usage: { inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, total: 1100 } })),
    });
    return p;
}

async function setup({ limits = [], now = () => T0 } = {}) {
    const llmProvider = provider();
    const priceCatalog = await new PriceCatalog({ llmProvider, repository: new MemoryPriceRepository(), adminRoles: ['finops'], now }).init();
    const limitService = await new LimitService({ repository: new MemoryLimitRepository(), counterStore: new MemoryCounterStore(), seed: limits }).init();
    const accountService = { getByUsername: async (u) => ({ id: `acc-${u}`, tenantId: 'acme' }) };
    const repository = new MemoryUsageRepository();
    const usage = new UsageService({ repository, flushMs: 0, adminRoles: ['admin'] });
    const pipeline = new LlmCallPipeline({
        llmProvider,
        apiKeyRepository: { getApiKey: jest.fn(async () => 'k') },
        stages: [
            new CostStage(priceCatalog),
            new AdmissionStage({ limitService, callerDirectory: new CallerDirectory({ accountService }), priceCatalog, llmProvider }),
            new UsageStage(usage),
        ],
    });
    const call = (model = 'gpt-4o', username = 'ana') => pipeline.execute({ llm: { id: 'OpenAI', model, maxTokens: 100 }, messages: [{ role: 'user', content: 'hola' }] }, { origin: { username } });
    const records = async () => { await usage.flush(); return (await repository.query({})).records; };
    return { priceCatalog, call, records, llmProvider };
}

describe('FinOps', () => {
    test('Precio vigente por fecha: cada llamada se cobra con el precio en vigencia cuando empezó', async () => {
        let now = T0;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const { priceCatalog, call, records } = await setup({ now: () => now });
        await priceCatalog.setPrice('OpenAI', 'gpt-4o', { input: 5, output: 20, effectiveFrom: new Date(T0 + DAY).toISOString() }, { origin: { username: 'fin', roles: ['finops'] } });

        await call(); // before the new price
        now = T0 + 2 * DAY;
        await call(); // after
        const [before, after] = (await records()).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        expect(before.costMicroUsd).toBe(1000 * 2.5 + 100 * 10);
        expect(after.costMicroUsd).toBe(1000 * 5 + 100 * 20);
        expect(after.priceVersion).not.toBe(before.priceVersion);
    });

    test('Retirar un precio futuro por HTTP: el futuro se borra (y no se aplica), el vigente → 409 PRICE_IN_EFFECT, sin rol → 403', async () => {
        let now = T0;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        const { priceCatalog, call, records } = await setup({ now: () => now });
        const ai = Object.assign(Object.create(AiGateway.prototype), { _priceCatalog: priceCatalog });
        const auth = { authenticate: async (h) => ({ valid: true, principal: { preferred_username: h['x-user'], realm_access: { roles: h['x-user'] === 'fin' ? ['finops'] : [] } } }) };
        const adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false, authenticationService: auth });
        await adapter.start();
        const url = `http://127.0.0.1:${adapter._server.info.port}/llm/providers/OpenAI/prices/gpt-4o`;
        const req = (method, user, { query = '', body } = {}) => fetch(`${url}${query}`, { method, headers: { 'x-user': user, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        try {
            const future = new Date(T0 + DAY).toISOString();
            const current = new Date(T0 - DAY).toISOString();
            expect((await req('PUT', 'fin', { body: { input: 25, output: 100, effectiveFrom: future } })).status).toBe(201);
            expect((await req('PUT', 'fin', { body: { input: 2, output: 8, effectiveFrom: current } })).status).toBe(201);

            const forbidden = await req('DELETE', 'ana', { query: `?effectiveFrom=${future}` });
            expect(forbidden.status).toBe(403);

            const inEffect = await req('DELETE', 'fin', { query: `?effectiveFrom=${current}` });
            expect(inEffect.status).toBe(409);
            expect(await inEffect.json()).toMatchObject({ code: 'PRICE_IN_EFFECT' });

            const removed = await req('DELETE', 'fin', { query: `?effectiveFrom=${future}` });
            expect(removed.status).toBe(200);
            expect((await req('DELETE', 'fin', { query: `?effectiveFrom=${future}` })).status).toBe(404);

            now = T0 + 2 * DAY; // the withdrawn price never applies: the one in effect stays
            await call();
            expect((await records())[0].costMicroUsd).toBe(1000 * 2 + 100 * 8);
        } finally { await adapter.stop(); }
    });

    test('Downgrade: el registro de uso indica el modelo pedido y el que respondió, con el costo del más barato', async () => {
        const { call, records, llmProvider } = await setup({ limits: [{ id: 'cap', scope: { type: 'user' }, metric: 'requests', window: 'day', limit: 1, action: 'downgrade', downgradeTo: 'gpt-4o-mini', models: ['gpt-4o'] }] });
        await call();
        const second = await call();
        expect(second.response.message).toBe('ok gpt-4o-mini');
        expect(llmProvider.adapters.get('OpenAI').send.mock.calls[1][1].llm.model).toBe('gpt-4o-mini');
        const rows = (await records()).sort((a, b) => a.timestamp.localeCompare(b.timestamp) || (a.model === 'gpt-4o' ? -1 : 1));
        expect(rows[0]).toMatchObject({ requestedModel: 'gpt-4o', model: 'gpt-4o', costMicroUsd: 1000 * 2.5 + 100 * 10 });
        expect(rows[1]).toMatchObject({ requestedModel: 'gpt-4o', model: 'gpt-4o-mini', costMicroUsd: Math.round(1000 * 0.15 + 100 * 0.6) });
    });
});
