// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * RateLimiter — classic token bucket.
 *
 * Holds up to `capacity` tokens, refilling at `refillPerSecond` (fractional
 * tokens accrue between calls — refill is computed lazily from elapsed wall
 * time on every tryAcquire(), no background timer). Each tryAcquire() call
 * consumes one token if available; otherwise it fails immediately (no
 * queueing) — appropriate for interactive LLM calls, where a caller waiting
 * on a queued request is worse than a fast, explicit rejection.
 */
module.exports = class RateLimiter {

    /**
     * @param {object} [opts]
     * @param {number} [opts.capacity=60]         - Max burst size — tokens available with no prior consumption.
     * @param {number} [opts.refillPerSecond=1]   - Tokens restored per second, up to capacity.
     */
    constructor({ capacity = 60, refillPerSecond = 1 } = {}) {
        this._capacity = capacity;
        this._refillPerSecond = refillPerSecond;
        this._tokens = capacity;
        this._lastRefillAt = Date.now();
    }

    get capacity() { return this._capacity; }

    /** Milliseconds until one token is available (0 when one already is). */
    get retryAfterMs() {
        this._refill();
        if (this._tokens >= 1 || this._refillPerSecond <= 0) return 0;
        return Math.ceil(((1 - this._tokens) / this._refillPerSecond) * 1000);
    }

    /** @returns {number} Tokens currently available (after applying any pending refill). */
    get availableTokens() {
        this._refill();
        return this._tokens;
    }

    _refill() {
        const now = Date.now();
        const elapsedSeconds = (now - this._lastRefillAt) / 1000;
        if (elapsedSeconds <= 0) return;
        this._tokens = Math.min(this._capacity, this._tokens + elapsedSeconds * this._refillPerSecond);
        this._lastRefillAt = now;
    }

    /**
     * Attempts to consume one token.
     * @returns {boolean} true if a token was available and consumed, false otherwise.
     */
    tryAcquire() {
        this._refill();
        if (this._tokens >= 1) {
            this._tokens -= 1;
            return true;
        }
        return false;
    }
};
