// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const EvaluatorHandler = require('./EvaluatorHandler');
const PipelineContext = require('../PipelineContext');

describe('EvaluatorHandler', () => {
    test('does nothing when there is no response', async () => {
        const evaluator = { evaluate: jest.fn() };
        const handler = new EvaluatorHandler(evaluator);
        const context = new PipelineContext({ message: {} });

        await handler.handleOutput(context);

        expect(evaluator.evaluate).not.toHaveBeenCalled();
    });

    test('records issues without blocking by default when the response fails evaluation', async () => {
        const evaluator = {
            evaluate: jest.fn(async () => ({ passed: false, overall: 0.4, issues: ['low relevance'] }))
        };
        const handler = new EvaluatorHandler(evaluator);
        const context = new PipelineContext({ message: {} });
        context.response = 'a weak reply';

        await handler.handleOutput(context);

        expect(context.blocked).toBe(false);
        expect(context.issues).toEqual(['Quality: low relevance']);
        expect(context.evalResult.passed).toBe(false);
    });

    test('blocks when blockOnFail is set and the evaluation fails', async () => {
        const evaluator = {
            evaluate: jest.fn(async () => ({ passed: false, overall: 0.2, issues: ['unsafe content'] }))
        };
        const handler = new EvaluatorHandler(evaluator, { blockOnFail: true });
        const context = new PipelineContext({ message: {} });
        context.response = 'a bad reply';

        await handler.handleOutput(context);

        expect(context.blocked).toBe(true);
        expect(context.blockReason).toBe('Response quality below threshold (overall: 0.20)');
    });

    test('does not block or add issues when the evaluation passes', async () => {
        const evaluator = { evaluate: jest.fn(async () => ({ passed: true, overall: 0.95, issues: [] })) };
        const handler = new EvaluatorHandler(evaluator, { blockOnFail: true });
        const context = new PipelineContext({ message: {} });
        context.response = 'a great reply';

        await handler.handleOutput(context);

        expect(context.blocked).toBe(false);
        expect(context.issues).toEqual([]);
    });

    test('passes skill, instruction and response through to evaluate()', async () => {
        const evaluator = { evaluate: jest.fn(async () => ({ passed: true, overall: 1, issues: [] })) };
        const handler = new EvaluatorHandler(evaluator);
        const context = new PipelineContext({ skill: 'search', message: {} });
        context.instruction = 'find debtor 123';
        context.response = 'debtor found';

        await handler.handleOutput(context);

        expect(evaluator.evaluate).toHaveBeenCalledWith({
            skill: 'search',
            instruction: 'find debtor 123',
            response: 'debtor found'
        });
    });
});
