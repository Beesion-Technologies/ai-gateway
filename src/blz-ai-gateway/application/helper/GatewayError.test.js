// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const GatewayError = require('./GatewayError');
const CircuitBreaker = require('./CircuitBreaker');
const RateLimiter = require('./RateLimiter');
const LlmProvider = require('../core/LlmProvider');

describe('GatewayError', () => {
    test('carries status, code, headers and a response body', () => {
        const err = new GatewayError(503, 'PROVIDER_UNAVAILABLE', 'down', { headers: { 'Retry-After': '5' }, details: { provider: 'Claude' } });
        expect(err).toBeInstanceOf(Error);
        expect(err).toMatchObject({ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE', headers: { 'Retry-After': '5' } });
        expect(err.toResponseBody()).toEqual({ error: 'down', code: 'PROVIDER_UNAVAILABLE', message: 'down', details: { provider: 'Claude' } });
        expect(GatewayError.retryAfterSeconds(0)).toBe('1');
        expect(GatewayError.retryAfterSeconds(2500)).toBe('3');
    });
});

describe('retryAfterMs', () => {
    afterEach(() => jest.useRealTimers());

    test('CircuitBreaker: remaining cooldown while open', () => {
        jest.useFakeTimers();
        const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 10000 });
        expect(breaker.retryAfterMs).toBe(0);
        breaker.onFailure();
        jest.advanceTimersByTime(4000);
        expect(breaker.retryAfterMs).toBe(6000);
    });

    test('RateLimiter: time until the next token', () => {
        jest.useFakeTimers();
        const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 0.5 });
        expect(limiter.retryAfterMs).toBe(0);
        limiter.tryAcquire();
        expect(limiter.retryAfterMs).toBe(2000);
    });
});

describe('LlmProvider typed errors', () => {
    const card = { models: [{ id: 'm1' }] };
    const request = { llm: { id: 'P', model: 'm1' }, messages: [{ role: 'user', content: 'hi' }] };

    function providerFailingWith(err) {
        const provider = new LlmProvider();
        provider.register({ id: 'P', card, send: jest.fn(async () => { throw err; }) });
        return provider;
    }

    test('gateway-side rejections keep their message and gain status/code', async () => {
        const provider = new LlmProvider();
        await expect(provider.send({ llm: { id: 'Nope' }, messages: [{ role: 'user', content: 'x' }] }, 'k'))
            .rejects.toMatchObject({ httpStatus: 404, code: 'LLM_NOT_REGISTERED', message: 'Adapter "Nope" not registered' });
        await expect(provider.send(null, 'k')).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_LLM_REQUEST' });
    });

    test('an open circuit answers 503 PROVIDER_UNAVAILABLE with Retry-After', async () => {
        const provider = providerFailingWith(Object.assign(new Error('down'), { status: 500 }));
        for (let i = 0; i < 5; i++) await provider.send(request, 'k').catch(() => {});
        const err = await provider.send(request, 'k').catch(e => e);
        expect(err).toMatchObject({ httpStatus: 503, code: 'PROVIDER_UNAVAILABLE' });
        expect(err.message).toContain('503 Provider Unavailable');
        expect(Number(err.headers['Retry-After'])).toBeGreaterThan(0);
    });

    test.each([
        [429, 429, 'PROVIDER_RATE_LIMITED'],
        [401, 502, 'PROVIDER_AUTH_FAILED'],
        [400, 400, 'PROVIDER_REJECTED_REQUEST'],
        [503, 503, 'PROVIDER_UNAVAILABLE'],
        [529, 503, 'PROVIDER_UNAVAILABLE'],
        [500, 502, 'PROVIDER_ERROR'],
    ])('provider %i → gateway %i %s, original error kept', async (upstream, httpStatus, code) => {
        const original = Object.assign(new Error(`provider said ${upstream}`), { status: upstream, code: 'provider_code', headers: { 'retry-after': '7', 'set-cookie': 'secret' } });
        const err = await providerFailingWith(original).send(request, 'k').catch(e => e);
        expect(err).toBe(original);
        expect(err).toMatchObject({ httpStatus, code, upstreamStatus: upstream, providerCode: 'provider_code', provider: 'P' });
        expect(err.headers['set-cookie']).toBeUndefined();
        if (httpStatus === 429 || httpStatus === 503) expect(err.headers).toEqual({ 'Retry-After': '7' });
    });

    test('network errors and timeouts', async () => {
        const reset = await providerFailingWith(Object.assign(new Error('socket'), { code: 'ECONNRESET' })).send(request, 'k').catch(e => e);
        expect(reset).toMatchObject({ httpStatus: 502, code: 'PROVIDER_UNREACHABLE', providerCode: 'ECONNRESET' });
        const timeout = await providerFailingWith(Object.assign(new Error('slow'), { code: 'ETIMEDOUT' })).send(request, 'k').catch(e => e);
        expect(timeout).toMatchObject({ httpStatus: 504, code: 'PROVIDER_TIMEOUT' });
    });

    test('SDK connection errors (APIConnectionError, name "Error", cause chain) → 502/504 and count for the breaker', async () => {
        class APIConnectionError extends Error {}
        class APIConnectionTimeoutError extends Error {}
        const refused = new APIConnectionError('Connection error.', { cause: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }) });
        expect(refused.code).toBeUndefined();
        expect(await providerFailingWith(refused).send(request, 'k').catch(e => e)).toMatchObject({ httpStatus: 502, code: 'PROVIDER_UNREACHABLE' });
        expect(await providerFailingWith(new APIConnectionTimeoutError('Request timed out.')).send(request, 'k').catch(e => e)).toMatchObject({ httpStatus: 504, code: 'PROVIDER_TIMEOUT' });

        const provider = providerFailingWith(new APIConnectionError('Connection error.'));
        for (let i = 0; i < 5; i++) await provider.send(request, 'k').catch(() => {});
        expect(await provider.send(request, 'k').catch(e => e)).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' }); // breaker counted them
    });

    test('an error the provider classification does not know stays as it was (500)', async () => {
        const err = await providerFailingWith(new TypeError('adapter bug')).send(request, 'k').catch(e => e);
        expect(err.httpStatus).toBeUndefined();
    });
});
