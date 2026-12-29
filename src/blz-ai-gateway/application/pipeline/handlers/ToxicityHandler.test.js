// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ToxicityHandler = require('./ToxicityHandler');
const PipelineContext = require('../PipelineContext');

describe('ToxicityHandler', () => {
    describe('handleInput', () => {
        test('does nothing when there is no instruction', async () => {
            const detector = { detectSync: jest.fn(), detect: jest.fn() };
            const handler = new ToxicityHandler(detector);
            const context = new PipelineContext({ message: {} });

            await handler.handleInput(context);

            expect(detector.detectSync).not.toHaveBeenCalled();
            expect(context.blocked).toBe(false);
        });

        test('blocks when the sync detector flags the instruction as toxic', async () => {
            const detector = { detectSync: jest.fn(() => ({ toxic: true, reason: 'insult' })) };
            const handler = new ToxicityHandler(detector);
            const context = new PipelineContext({ message: {} });
            context.instruction = 'you are useless';

            await handler.handleInput(context);

            expect(context.blocked).toBe(true);
            expect(context.blockReason).toBe('Toxic input detected: insult');
        });

        test('does not block clean input', async () => {
            const detector = { detectSync: jest.fn(() => ({ toxic: false })) };
            const handler = new ToxicityHandler(detector);
            const context = new PipelineContext({ message: {} });
            context.instruction = 'please help me find debtor 123';

            await handler.handleInput(context);

            expect(context.blocked).toBe(false);
        });
    });

    describe('handleOutput', () => {
        test('does nothing when there is no response', async () => {
            const detector = { detect: jest.fn() };
            const handler = new ToxicityHandler(detector);
            const context = new PipelineContext({ message: {} });

            await handler.handleOutput(context);

            expect(detector.detect).not.toHaveBeenCalled();
        });

        test('blocks when the async detector flags the response as toxic', async () => {
            const detector = { detect: jest.fn(async () => ({ toxic: true, reason: 'harassment' })) };
            const handler = new ToxicityHandler(detector);
            const context = new PipelineContext({ message: {} });
            context.response = 'a harmful reply';

            await handler.handleOutput(context);

            expect(context.blocked).toBe(true);
            expect(context.blockReason).toBe('Toxic output detected: harassment');
        });
    });
});
