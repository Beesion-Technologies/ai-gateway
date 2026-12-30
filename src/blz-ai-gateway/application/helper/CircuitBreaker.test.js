// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const CircuitBreaker = require('./CircuitBreaker');

describe('CircuitBreaker', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('starts closed', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
        expect(breaker.state).toBe('closed');
        expect(breaker.isOpen()).toBe(false);
    });

    test('stays closed below the failure threshold', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
        breaker.onFailure();
        breaker.onFailure();
        expect(breaker.state).toBe('closed');
        expect(breaker.isOpen()).toBe(false);
        expect(breaker.consecutiveFailures).toBe(2);
    });

    test('opens once the failure threshold is reached', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
        breaker.onFailure();
        breaker.onFailure();
        breaker.onFailure();
        expect(breaker.state).toBe('open');
        expect(breaker.isOpen()).toBe(true);
    });

    test('onSuccess resets the failure count and closes the circuit', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
        breaker.onFailure();
        breaker.onFailure();
        breaker.onSuccess();
        expect(breaker.consecutiveFailures).toBe(0);
        expect(breaker.state).toBe('closed');
    });

    test('transitions to half-open once cooldownMs elapses, without needing onFailure/onSuccess to be called', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000 });
        breaker.onFailure();
        expect(breaker.state).toBe('open');

        jest.advanceTimersByTime(999);
        expect(breaker.state).toBe('open');

        jest.advanceTimersByTime(1);
        expect(breaker.state).toBe('half-open');
        expect(breaker.isOpen()).toBe(false); // half-open lets a trial call through
    });

    test('a successful half-open trial closes the circuit', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000 });
        breaker.onFailure();
        jest.advanceTimersByTime(1000);
        expect(breaker.state).toBe('half-open');

        breaker.onSuccess();
        expect(breaker.state).toBe('closed');
        expect(breaker.isOpen()).toBe(false);
    });

    test('a failed half-open trial reopens the circuit with a fresh cooldown window', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000 });
        breaker.onFailure();
        jest.advanceTimersByTime(1000);
        expect(breaker.state).toBe('half-open');

        breaker.onFailure();
        expect(breaker.state).toBe('open');

        // Cooldown restarted from the half-open failure, not the original one —
        // advancing by only 999ms more (1999ms total) should still be open.
        jest.advanceTimersByTime(999);
        expect(breaker.state).toBe('open');
        jest.advanceTimersByTime(1);
        expect(breaker.state).toBe('half-open');
    });

    test('name defaults but can be set for error-message context', () => {
        expect(new CircuitBreaker().name).toBe('circuit');
        expect(new CircuitBreaker({ name: 'Claude' }).name).toBe('Claude');
    });

    test('after the cooldown one call is the trial; the others wait for how it ends', () => {
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 20 });
        breaker.onFailure();
        jest.advanceTimersByTime(30);
        expect(Array.from({ length: 5 }, () => breaker.isOpen())).toEqual([false, true, true, true, true]);
        breaker.onNeutral();
        expect(breaker.isOpen()).toBe(false);
        breaker.onSuccess();
        expect([breaker.isOpen(), breaker.isOpen()]).toEqual([false, false]);
    });
});
