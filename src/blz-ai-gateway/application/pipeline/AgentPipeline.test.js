// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentPipeline = require('./AgentPipeline');

describe('AgentPipeline', () => {
    let pipeline;

    beforeEach(() => {
        pipeline = new AgentPipeline();
    });

    describe('buildContext', () => {
        test('extracts the instruction from the first text part', () => {
            const context = pipeline.buildContext({
                agentName: 'debtorAgent',
                skill: 'search',
                roles: ['agent-user'],
                username: 'jdoe',
                taskId: 'task-1',
                message: { parts: [{ type: 'text', text: 'find debtor 123' }] }
            });
            expect(context.instruction).toBe('find debtor 123');
            expect(context.data).toEqual({});
        });

        test('merges all data parts into a single object', () => {
            const context = pipeline.buildContext({
                message: {
                    parts: [
                        { type: 'data', data: { a: 1 } },
                        { type: 'data', data: { b: 2 } }
                    ]
                }
            });
            expect(context.data).toEqual({ a: 1, b: 2 });
        });

        test('defaults instruction to empty string and data to {} when there are no parts', () => {
            const context = pipeline.buildContext({ message: {} });
            expect(context.instruction).toBe('');
            expect(context.data).toEqual({});
        });
    });

    describe('runInput', () => {
        test('runs registered handlers in order', async () => {
            const calls = [];
            pipeline.register('first', { handleInput: async () => calls.push('first') });
            pipeline.register('second', { handleInput: async () => calls.push('second') });

            const context = pipeline.buildContext({ message: {} });
            await pipeline.runInput(['second', 'first'], context);

            expect(calls).toEqual(['second', 'first']);
        });

        test('stops the chain as soon as a handler blocks', async () => {
            const calls = [];
            pipeline.register('blocker', { handleInput: async (ctx) => { calls.push('blocker'); ctx.block('nope'); } });
            pipeline.register('never', { handleInput: async () => calls.push('never') });

            const context = pipeline.buildContext({ message: {} });
            await pipeline.runInput(['blocker', 'never'], context);

            expect(calls).toEqual(['blocker']);
            expect(context.blocked).toBe(true);
            expect(context.blockReason).toBe('nope');
        });

        test('skips unknown handler names without throwing', async () => {
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const context = pipeline.buildContext({ message: {} });
            await expect(pipeline.runInput(['does-not-exist'], context)).resolves.toBeUndefined();
            warn.mockRestore();
        });

        test('skips handlers with no handleInput method', async () => {
            pipeline.register('output-only', { handleOutput: async () => {} });
            const context = pipeline.buildContext({ message: {} });
            await expect(pipeline.runInput(['output-only'], context)).resolves.toBeUndefined();
        });

        test('treats a missing handlerNames array as a no-op', async () => {
            const context = pipeline.buildContext({ message: {} });
            await expect(pipeline.runInput(undefined, context)).resolves.toBeUndefined();
        });
    });

    describe('runOutput', () => {
        test('stops the chain as soon as a handler blocks', async () => {
            const calls = [];
            pipeline.register('blocker', { handleOutput: async (ctx) => { calls.push('blocker'); ctx.block('bad response'); } });
            pipeline.register('never', { handleOutput: async () => calls.push('never') });

            const context = pipeline.buildContext({ message: {} });
            context.response = 'some response';
            await pipeline.runOutput(['blocker', 'never'], context);

            expect(calls).toEqual(['blocker']);
            expect(context.blocked).toBe(true);
        });
    });
});
