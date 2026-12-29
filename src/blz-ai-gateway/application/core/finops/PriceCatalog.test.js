// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const PriceCatalog = require('./PriceCatalog');
const CostCalculator = require('./CostCalculator');
const CostStage = require('./CostStage');
const Price = require('./Price');
const LlmProvider = require('../LlmProvider');
const CallContext = require('../llm/CallContext');
const MemoryPriceRepository = require('../../../infraestructure/output/repository/price/MemoryPriceRepository');
const ClaudeAdapter = require('../../../infraestructure/output/llm/ClaudeAdapter');

function provider() {
    const p = new LlmProvider();
    p.register({
        id: 'Acme',
        card: { models: [
            { id: 'big', default: true, price: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 } },
            { id: 'small' }, // no price
        ] },
        send: jest.fn(),
    });
    return p;
}

describe('Price', () => {
    test('normalizes and validates', () => {
        expect(Price.normalize({ input: '1.5', output: 2 })).toEqual({ currency: 'USD', input: 1.5, output: 2, effectiveFrom: null });
        expect(() => Price.normalize({ input: 1 })).toThrow(/"output" is required/);
        expect(() => Price.normalize({ input: -1, output: 1 })).toThrow(/>= 0/);
        expect(() => Price.normalize({ input: 1, output: 1, currency: 'EUR' })).toThrow(/USD only/);
        expect(() => Price.normalize({ input: 1, output: 1, effectiveFrom: 'tomorrow' })).toThrow(/date/);
    });

    test('version is stable and changes with the price', () => {
        const a = Price.normalize({ input: 1, output: 2 });
        expect(Price.version(a)).toBe(Price.version({ ...a }));
        expect(Price.version(a)).not.toBe(Price.version({ ...a, output: 3 }));
    });
});

describe('CostCalculator', () => {
    test('micro-USD = Σ tokens × USD per 1M tokens, rounded once', () => {
        const price = { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
        // 1000 in ($0.003) + 500 out ($0.0075) + 2000 cache write ($0.0075) + 10000 cache read ($0.003) = $0.021
        expect(CostCalculator.costMicroUsd({ inputTokens: 1000, outputTokens: 500, cacheWriteTokens: 2000, cacheReadTokens: 10000 }, price)).toBe(21000);
        expect(CostCalculator.toUsd(21000)).toBe(0.021);
    });

    test('cache prices default to input; no price → null (never 0)', () => {
        expect(CostCalculator.costMicroUsd({ cacheReadTokens: 1000 }, { input: 2, output: 4 })).toBe(2000);
        expect(CostCalculator.costMicroUsd({ inputTokens: 10 }, null)).toBeNull();
        expect(CostCalculator.costMicroUsd(undefined, { input: 1, output: 1 })).toBe(0);
    });
});

describe('PriceCatalog', () => {
    test('card prices; default model when none given; unpriced models → null', async () => {
        const catalog = await new PriceCatalog({ llmProvider: provider() }).init();
        expect(catalog.priceFor('Acme', 'big')).toMatchObject({ source: 'card', model: 'big', price: { input: 3, output: 15 } });
        expect(catalog.priceFor('Acme', null)).toMatchObject({ model: 'big' });
        expect(catalog.priceFor('Acme', 'small')).toBeNull();
        expect(catalog.priceFor('Nope', 'x')).toBeNull();
        expect(catalog.runtimeEnabled).toBe(false);
        await expect(catalog.setPrice('Acme', 'small', { input: 1, output: 1 })).rejects.toMatchObject({ httpStatus: 404, code: 'PRICES_NOT_CONFIGURED' });
    });

    test('runtime prices apply from their effectiveFrom on; past calls keep the old price', async () => {
        let now = Date.parse('2026-06-01T00:00:00Z');
        const catalog = await new PriceCatalog({ llmProvider: provider(), repository: new MemoryPriceRepository(), now: () => now }).init();
        await catalog.setPrice('Acme', 'big', { input: 2, output: 10, effectiveFrom: '2026-07-01' }, { origin: { username: 'fin' } });
        await catalog.setPrice('Acme', 'small', { input: 0.5, output: 1 }); // effective now

        expect(catalog.priceFor('Acme', 'big', Date.parse('2026-06-15')).price.input).toBe(3);   // card
        expect(catalog.priceFor('Acme', 'big', Date.parse('2026-07-02'))).toMatchObject({ source: 'runtime', price: { input: 2 } });
        expect(catalog.priceFor('Acme', 'small')).toMatchObject({ source: 'runtime', price: { input: 0.5 } });

        const history = catalog.history('Acme', 'big');
        expect(history.history.map(h => h.source)).toEqual(['card', 'runtime']);
        expect(history.history[1].updatedBy).toBe('fin');

        now = Date.parse('2026-08-01');
        expect(catalog.list().find(p => p.model === 'big').price.input).toBe(2);
    });

    test('setPrice: duplicate → 409, unknown LLM → 404, invalid → 400, admin roles → 403', async () => {
        const catalog = await new PriceCatalog({ llmProvider: provider(), repository: new MemoryPriceRepository(), adminRoles: ['finops'] }).init();
        const admin = { origin: { roles: ['finops'] } };
        await catalog.setPrice('Acme', 'big', { input: 1, output: 1, effectiveFrom: '2026-01-01' }, admin);
        await expect(catalog.setPrice('Acme', 'big', { input: 2, output: 2, effectiveFrom: '2026-01-01' }, admin)).rejects.toMatchObject({ httpStatus: 409 });
        await expect(catalog.setPrice('Nope', 'big', { input: 1, output: 1 }, admin)).rejects.toMatchObject({ httpStatus: 404 });
        await expect(catalog.setPrice('Acme', 'big', { input: 'x', output: 1 }, admin)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(catalog.setPrice('Acme', 'big', { input: 1, output: 1 }, { origin: { roles: ['viewer'] } })).rejects.toMatchObject({ httpStatus: 403 });
    });

    test('a failed refresh keeps the last known prices', async () => {
        let now = 0;
        const repository = new MemoryPriceRepository();
        const catalog = await new PriceCatalog({ llmProvider: provider(), repository, refreshMs: 10, now: () => now }).init();
        await catalog.setPrice('Acme', 'small', { input: 1, output: 1, effectiveFrom: '1970-01-01' });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        repository.list = jest.fn(async () => { throw new Error('db down'); });
        now = 100;
        catalog.priceFor('Acme', 'small'); // triggers the refresh
        await new Promise(r => setImmediate(r));
        expect(catalog.priceFor('Acme', 'small')).toMatchObject({ source: 'runtime' });
        jest.restoreAllMocks();
    });

    test('the Claude card declares prices for every model', () => {
        const card = new ClaudeAdapter().card;
        for (const model of card.models) expect(Price.normalize(model.price).input).toBeGreaterThan(0);
    });
});

describe('CostStage', () => {
    test('prices the call into the context and records the metric', async () => {
        const telemetry = { recordMetric: jest.fn() };
        const stage = new CostStage(await new PriceCatalog({ llmProvider: provider() }).init(), telemetry);
        const ctx = new CallContext({ request: { llm: { id: 'Acme', model: 'big' } }, route: 'llm.call' });
        ctx.response = { usage: { inputTokens: 1000, outputTokens: 1000 } };
        stage.after(ctx);
        expect(ctx.costMicroUsd).toBe(18000);
        expect(ctx.priceVersion).toEqual(expect.any(String));
        expect(telemetry.recordMetric).toHaveBeenCalledWith('llm.cost', 0.018, { provider: 'Acme', model: 'big', route: 'llm.call' });

        const unpriced = new CallContext({ request: { llm: { id: 'Acme', model: 'small' } }, route: 'llm.call' });
        unpriced.response = { usage: { inputTokens: 1 } };
        stage.after(unpriced);
        expect(unpriced.costMicroUsd).toBeNull();
        expect(telemetry.recordMetric).toHaveBeenCalledWith('finops.unpriced_calls', 1, expect.objectContaining({ model: 'small' }));
    });
});

describe('PriceCatalog: card models declared as "{adapterId}/{model}" (ElevenLabs/agent, AzureOpenAI/<deployment>)', () => {
    function prefixed() {
        const p = new LlmProvider();
        p.register({
            id: 'AzureOpenAI',
            card: { models: [{ id: 'AzureOpenAI/gpt-4o', default: true, price: { input: 2.5, output: 10 } }, { id: 'AzureOpenAI/whisper', type: 'audio', price: { audioPerMinute: 0.006 } }] },
            send: jest.fn(),
        });
        return p;
    }

    test('a call names the model without its prefix (the id the provider sees) and still gets the card price', () => {
        const catalog = new PriceCatalog({ llmProvider: prefixed() });
        expect(catalog.priceFor('AzureOpenAI', 'gpt-4o')).toMatchObject({ source: 'card', price: { input: 2.5, output: 10 } });
        expect(catalog.priceFor('AzureOpenAI', 'AzureOpenAI/gpt-4o')).toMatchObject({ source: 'card', price: { input: 2.5 } });
        expect(catalog.priceFor('AzureOpenAI', 'whisper').price.audioPerMinute).toBe(0.006);
        expect(catalog.priceFor('AzureOpenAI', 'gpt-4o-2024-11-20')).toMatchObject({ price: { input: 2.5 } }); // dated snapshot → base
        expect(catalog.priceFor('AzureOpenAI', 'nope')).toBeNull();
    });

    test('a runtime price set with or without the prefix is the same model, and wins from its date', async () => {
        let now = Date.parse('2026-01-01T00:00:00Z');
        const catalog = new PriceCatalog({ llmProvider: prefixed(), repository: new MemoryPriceRepository(), now: () => now });
        await catalog.init();
        await catalog.setPrice('AzureOpenAI', 'gpt-4o', { input: 2, output: 8, effectiveFrom: '2026-02-01T00:00:00Z' });
        const record = await catalog.setPrice('AzureOpenAI', 'AzureOpenAI/gpt-4o', { input: 1, output: 4, effectiveFrom: '2026-03-01T00:00:00Z' });
        expect(record.model).toBe('AzureOpenAI/gpt-4o');
        expect(catalog.priceFor('AzureOpenAI', 'gpt-4o').price.input).toBe(2.5);
        now = Date.parse('2026-02-15T00:00:00Z');
        expect(catalog.priceFor('AzureOpenAI', 'gpt-4o').price.input).toBe(2);
        now = Date.parse('2026-03-15T00:00:00Z');
        expect(catalog.priceFor('AzureOpenAI', 'gpt-4o')).toMatchObject({ source: 'runtime', price: { input: 1 } });
        expect(catalog.history('AzureOpenAI', 'gpt-4o').history.map(h => h.source)).toEqual(['card', 'runtime', 'runtime']);
    });
});
