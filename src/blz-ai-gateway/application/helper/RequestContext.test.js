// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const RequestContext = require('./RequestContext');

describe('RequestContext', () => {
    test('outside a request there is no context', () => {
        expect(RequestContext.get()).toBeNull();
        expect(RequestContext.correlationId()).toBeNull();
        expect(RequestContext.logFields()).toEqual({});
    });

    test('run() exposes the context across awaits and timers', async () => {
        const seen = await RequestContext.run({ correlationId: 'abc', transport: 'http' }, async () => {
            await new Promise(r => setTimeout(r, 5));
            const inTimer = await new Promise(r => setImmediate(() => r(RequestContext.correlationId())));
            return { afterAwait: RequestContext.correlationId(), inTimer };
        });
        expect(seen).toEqual({ afterAwait: 'abc', inTimer: 'abc' });
        expect(RequestContext.get()).toBeNull();
    });

    test('concurrent requests do not see each other', async () => {
        const one = RequestContext.run({ correlationId: 'one' }, async () => {
            await new Promise(r => setTimeout(r, 10));
            return RequestContext.correlationId();
        });
        const two = RequestContext.run({ correlationId: 'two' }, async () => RequestContext.correlationId());
        expect(await Promise.all([one, two])).toEqual(['one', 'two']);
    });

    test('set() adds fields to the current context only', async () => {
        RequestContext.set('taskId', 'ignored'); // outside: no-op, no throw
        await RequestContext.run({ correlationId: 'c' }, async () => {
            RequestContext.set('taskId', 't-1');
            await Promise.resolve();
            expect(RequestContext.logFields()).toEqual({ correlation_id: 'c', task_id: 't-1' });
        });
    });

    test('run() copies the given object (caller mutations do not leak in)', () => {
        const ctx = { correlationId: 'x' };
        RequestContext.run(ctx, () => { ctx.correlationId = 'changed'; expect(RequestContext.correlationId()).toBe('x'); });
    });

    describe('correlationIdFrom', () => {
        test('keeps a safe caller-supplied id', () => {
            expect(RequestContext.correlationIdFrom('req-123_ABC.4:5')).toBe('req-123_ABC.4:5');
            expect(RequestContext.correlationIdFrom(['first', 'second'])).toBe('first');
        });

        test.each([
            ['missing', undefined],
            ['empty', ''],
            ['newline (log injection)', 'a\nb'],
            ['spaces', 'a b'],
            ['too long', 'x'.repeat(129)],
            ['not a string', 42],
        ])('replaces an unsafe id: %s', (_label, value) => {
            const id = RequestContext.correlationIdFrom(value);
            expect(id).toMatch(/^[0-9a-f-]{36}$/);
        });
    });
});
