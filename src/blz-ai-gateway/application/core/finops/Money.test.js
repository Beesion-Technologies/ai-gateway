// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Money = require('./Money.js');
const CostCalculator = require('./CostCalculator.js');
const CostStage = require('./CostStage.js');
const UsageRecord = require('../usage/UsageRecord.js');
const UsageSummary = require('../usage/UsageSummary.js');

describe('Money — decimal arithmetic for costs (decimal.js, never binary floats)', () => {
    test('sums that drift in floating point are exact', () => {
        expect(0.1 + 0.2).not.toBe(0.3); // the problem being avoided
        expect(Money.sum([0.1, 0.2])).toBe(0.3);
        expect(Money.add(0.1, 0.2)).toBe(0.3);
        expect(Money.sub(0.3, 0.1)).toBe(0.2);
        expect(Money.sum([null, undefined, 'x', 2])).toBe(2);
    });

    test('unit conversions are exact and round half up', () => {
        expect(Money.microFromNano(20)).toBe(0.02);
        expect(Money.microFromNano(60)).toBe(0.06);
        expect(Money.usdFromNano(20)).toBe(0.00000002);
        expect(Money.usdFromNano(5000)).toBe(0.000005);
        expect(Money.nanoFromMicro(0.06)).toBe(60);
        expect(Money.nanoFromMicro(48)).toBe(48000);
        expect(Money.nanoFromUsd(0.0035)).toBe(3500000);
        expect(Money.nanoFromUsd(1.005)).toBe(1005000000); // 1.005 * 1e9 = 1004999999.9999999 in floats
        expect(Money.microRoundedFromNano(1500)).toBe(2);   // half up
        expect(Money.microRoundedFromNano(1499)).toBe(1);
        expect(Money.usdFromMicro(1500000)).toBe(1.5);
        expect(Money.round('12.5')).toBe(13);
    });

    test('missing or non-numeric values are null, never 0', () => {
        for (const fn of ['microFromNano', 'usdFromNano', 'nanoFromMicro', 'nanoFromUsd', 'microRoundedFromNano', 'usdFromMicro', 'round']) {
            expect(Money[fn](null)).toBeNull();
            expect(Money[fn](undefined)).toBeNull();
            expect(Money[fn](NaN)).toBeNull();
        }
    });

    test('nanoOf() reads costNanoUsd, or the costMicroUsd of records written before it', () => {
        expect(Money.nanoOf({ costNanoUsd: 20, costMicroUsd: 0.02 })).toBe(20);
        expect(Money.nanoOf({ costMicroUsd: 48 })).toBe(48000);
        expect(Money.nanoOf({ costMicroUsd: null })).toBeNull();
        expect(Money.nanoOf({})).toBeNull();
        expect(Money.nanoOf(null)).toBeNull();
    });
});

describe('CostCalculator — nano-USD', () => {
    const embedding = { input: 0.02, output: 0 };        // text-embedding-3-small, USD per 1M tokens

    test('a call of a few tokens of a cheap model is no longer rounded to 0', () => {
        expect(CostCalculator.costNanoUsd({ inputTokens: 1 }, embedding)).toBe(20);
        expect(CostCalculator.costNanoUsd({ inputTokens: 3 }, embedding)).toBe(60); // 3 × 0.02 × 1e3 = 60.00000000000001 in floats
        expect(CostCalculator.costMicroUsd({ inputTokens: 10 }, embedding)).toBe(0.2);
        expect(CostCalculator.nanoToUsd(CostCalculator.costNanoUsd({ inputTokens: 10 }, embedding))).toBe(0.0000002);
    });

    test('same totals as before for regular calls (micro-USD × 1000)', () => {
        const gpt4o = { input: 2.5, output: 10 };
        expect(CostCalculator.costNanoUsd({ inputTokens: 15, outputTokens: 1 }, gpt4o)).toBe(47500);
        expect(CostCalculator.costMicroUsd({ inputTokens: 15, outputTokens: 1 }, gpt4o)).toBe(47.5);
        const claude = { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
        expect(CostCalculator.costNanoUsd({ inputTokens: 1000, outputTokens: 500, cacheWriteTokens: 200, cacheReadTokens: 100 }, claude))
            .toBe((1000 * 3 + 500 * 15 + 200 * 3.75 + 100 * 0.3) * 1000);
    });

    test('non-token units: audio minutes, images, characters', () => {
        expect(CostCalculator.costNanoUsd({ audioDurationSeconds: 30 }, { input: 0, output: 0, audioPerMinute: 0.006 })).toBe(3000000);
        expect(CostCalculator.costNanoUsd({ images: 2 }, { input: 0, output: 0, perImage: 0.04 })).toBe(80000000);
        expect(CostCalculator.costNanoUsd({ characters: 33 }, { input: 0, output: 0, perMillionCharacters: 15 })).toBe(495000);
    });

    test('no price, or audio tokens without their price → null (unknown, never free)', () => {
        expect(CostCalculator.costNanoUsd({ inputTokens: 10 }, null)).toBeNull();
        expect(CostCalculator.costNanoUsd({ audioInputTokens: 10 }, { input: 1, output: 1 })).toBeNull();
        expect(CostCalculator.costMicroUsd({ inputTokens: 10 }, null)).toBeNull();
    });
});

describe('cost through the pipeline: CostStage → UsageRecord → UsageSummary', () => {
    test('1-token embeddings keep their cost end to end', () => {
        const catalog = { priceFor: () => ({ price: { input: 0.02, output: 0 }, version: 'v1', model: 'text-embedding-3-small' }) };
        const stage = new CostStage(catalog);
        const records = [1, 1, 1].map((tokens, i) => {
            const ctx = { adapterId: 'OpenAI', model: 'text-embedding-3-small', route: 'openai.embeddings', startedAt: Date.now(), response: { usage: { inputTokens: tokens } } };
            stage.after(ctx);
            expect(ctx.costNanoUsd).toBe(20);
            expect(ctx.costMicroUsd).toBe(0.02);
            return { ...UsageRecord.fromContext(ctx), id: `r${i}`, timestamp: '2026-12-18T10:00:00.000Z', status: 'ok' };
        });
        expect(records[0]).toMatchObject({ costNanoUsd: 20, costMicroUsd: 0.02, priceVersion: 'v1' });
        const [row] = UsageSummary.aggregate(records, []);
        expect(row).toMatchObject({ requests: 3, costNanoUsd: 60, costMicroUsd: 0.06, unpricedRequests: 0 });
    });
});
