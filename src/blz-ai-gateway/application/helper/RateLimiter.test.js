// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const RateLimiter = require('./RateLimiter');

describe('RateLimiter', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('starts full — allows up to capacity acquisitions with no wait', () => {
        const limiter = new RateLimiter({ capacity: 3, refillPerSecond: 1 });
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(false);
    });

    test('refills over time, up to capacity', () => {
        const limiter = new RateLimiter({ capacity: 2, refillPerSecond: 1 });
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(false);

        jest.advanceTimersByTime(1000); // +1 token
        expect(limiter.tryAcquire()).toBe(true);
        expect(limiter.tryAcquire()).toBe(false);
    });

    test('never refills past capacity', () => {
        const limiter = new RateLimiter({ capacity: 2, refillPerSecond: 1 });
        jest.advanceTimersByTime(60_000); // would be 60 tokens without the cap
        expect(limiter.availableTokens).toBe(2);
    });

    test('accrues fractional tokens between calls', () => {
        const limiter = new RateLimiter({ capacity: 5, refillPerSecond: 2 }); // 1 token per 500ms
        limiter.tryAcquire();
        limiter.tryAcquire();
        limiter.tryAcquire();
        limiter.tryAcquire();
        limiter.tryAcquire();
        expect(limiter.tryAcquire()).toBe(false);

        jest.advanceTimersByTime(499);
        expect(limiter.tryAcquire()).toBe(false);
        jest.advanceTimersByTime(1);
        expect(limiter.tryAcquire()).toBe(true);
    });

    test('availableTokens reflects pending refill without consuming a token', () => {
        const limiter = new RateLimiter({ capacity: 3, refillPerSecond: 1 });
        limiter.tryAcquire();
        limiter.tryAcquire();
        expect(limiter.availableTokens).toBe(1);
        expect(limiter.availableTokens).toBe(1); // reading doesn't consume
        jest.advanceTimersByTime(1000);
        expect(limiter.availableTokens).toBe(2);
    });
});
