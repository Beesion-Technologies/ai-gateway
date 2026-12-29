// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Withdrawing a future price loaded by mistake; source/confirmed.
const PriceCatalog = require('./PriceCatalog');
const Price = require('./Price');
const LlmProvider = require('../LlmProvider');
const MemoryPriceRepository = require('../../../infraestructure/output/repository/price/MemoryPriceRepository');

function catalog(now) {
    const p = new LlmProvider();
    p.register({ id: 'OpenAI', card: { id: 'OpenAI', models: [{ id: 'gpt-4o', default: true, price: { input: 2.5, output: 10 } }] }, send: async () => ({}) });
    return new PriceCatalog({ llmProvider: p, repository: new MemoryPriceRepository(), now: () => now });
}

describe('retirePrice', () => {
    test('a price not yet in effect can be withdrawn; one in effect never (409); unknown → 404', async () => {
        const now = Date.parse('2026-11-26T12:00:00Z');
        const c = catalog(now);
        await c.setPrice('OpenAI', 'gpt-4o', { input: 25, output: 100, effectiveFrom: '2026-12-01T00:00:00Z', source: 'tarifario', confirmed: false });
        await c.setPrice('OpenAI', 'gpt-4o', { input: 2, output: 8, effectiveFrom: '2026-11-01T00:00:00Z' });
        expect(c.history('OpenAI', 'gpt-4o').history.at(-1).price).toMatchObject({ input: 25, source: 'tarifario', confirmed: false });
        const removed = await c.retirePrice('OpenAI', 'gpt-4o', '2026-12-01T00:00:00Z');
        expect(removed.price.input).toBe(25);
        expect(c.history('OpenAI', 'gpt-4o').history.map(h => h.price.input)).toEqual([2.5, 2]);
        await expect(c.retirePrice('OpenAI', 'gpt-4o', '2026-11-01T00:00:00Z')).rejects.toMatchObject({ httpStatus: 409, code: 'PRICE_IN_EFFECT' });
        await expect(c.retirePrice('OpenAI', 'gpt-4o', '2027-01-01')).rejects.toMatchObject({ httpStatus: 404, code: 'PRICE_NOT_FOUND' });
        await expect(c.retirePrice('OpenAI', 'gpt-4o', 'nope')).rejects.toMatchObject({ httpStatus: 400 });
    });

    test('source and confirmed are validated and do not change the price version', () => {
        const a = Price.normalize({ input: 1, output: 2 });
        const b = Price.normalize({ input: 1, output: 2, source: 'porConfirmar', confirmed: false });
        expect(Price.version(a)).toBe(Price.version(b));
        expect(() => Price.normalize({ input: 1, output: 2, confirmed: 'no' })).toThrow(/confirmed/);
    });
});
