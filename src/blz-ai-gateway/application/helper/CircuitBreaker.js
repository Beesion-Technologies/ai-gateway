// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * CircuitBreaker — per-key failure gate with the standard closed → open →
 * half-open lifecycle.
 *
 * closed     — calls proceed normally. Consecutive failures accumulate;
 *              hitting failureThreshold opens the circuit.
 * open       — calls are rejected immediately (isOpen() === true) until
 *              cooldownMs has elapsed since the circuit opened.
 * half-open  — entered lazily (no timer — computed from elapsed time on
 *              read) once the cooldown elapses. Exactly like closed for the
 *              caller (isOpen() === false, one trial call is let through);
 *              that trial's outcome decides the next state: onSuccess()
 *              closes the circuit, onFailure() reopens it with a fresh
 *              cooldown window.
 *
 * Stateless with respect to *what* failed — the caller decides which
 * errors count as failures (see LlmProvider's provider-failure classifier)
 * and calls onSuccess()/onFailure() accordingly. Never call both for the
 * same attempt.
 */
module.exports = class CircuitBreaker {

    /**
     * @param {object} [opts]
     * @param {string} [opts.name]              - Identifier for error messages/logs.
     * @param {number} [opts.failureThreshold=5] - Consecutive failures (while closed) before opening.
     * @param {number} [opts.cooldownMs=30000]   - How long the circuit stays open before allowing a half-open trial.
     */
    constructor({ name = 'circuit', failureThreshold = 5, cooldownMs = 30000 } = {}) {
        this._name = name;
        this._failureThreshold = failureThreshold;
        this._cooldownMs = cooldownMs;
        this._state = 'closed';
        this._consecutiveFailures = 0;
        this._openedAt = null;
    }

    get name() { return this._name; }

    /** Milliseconds until an open circuit lets a trial call through (0 when not open). */
    get retryAfterMs() {
        if (this._state !== 'open' || this._openedAt === null) return 0;
        return Math.max(0, this._cooldownMs - (Date.now() - this._openedAt));
    }
    get consecutiveFailures() { return this._consecutiveFailures; }

    /**
     * Current lifecycle state, computed lazily — 'open' auto-transitions to
     * 'half-open' once cooldownMs has elapsed, without needing a timer.
     * @returns {'closed'|'open'|'half-open'}
     */
    get state() {
        if (this._state === 'open' && (Date.now() - this._openedAt) >= this._cooldownMs) {
            return 'half-open';
        }
        return this._state;
    }

    /**
     * @returns {boolean} true only while genuinely open (cooldown not yet elapsed) —
     *   false for 'closed' and 'half-open', both of which let calls through.
     */
    isOpen() {
        return this.state === 'open';
    }

    /** Records a successful call — closes the circuit and resets the failure count. */
    onSuccess() {
        this._state = 'closed';
        this._consecutiveFailures = 0;
        this._openedAt = null;
    }

    /** Records a failed call — opens the circuit once failureThreshold is reached (or immediately, if this was the half-open trial). */
    onFailure() {
        const currentState = this.state;
        this._consecutiveFailures++;

        if (currentState === 'half-open') {
            // The trial call failed — reopen with a fresh cooldown window.
            this._state = 'open';
            this._openedAt = Date.now();
            return;
        }

        if (this._consecutiveFailures >= this._failureThreshold) {
            this._state = 'open';
            this._openedAt = Date.now();
        }
    }
};
