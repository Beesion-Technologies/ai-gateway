// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * LlmRetryPolicy — whether and when to retry a failed LLM call.
 *
 *   routing:
 *     defaults:
 *       retry:     { attempts: 2, baseMs: 500, maxMs: 8000, maxRetryAfterMs: 20000, retryOn: [429, 502, 503, 504] }
 *       timeoutMs: 600000            # stream: bounds the wait for the first event
 *       streamIdleTimeoutMs: 60000   # stream: max gap between events once it started (default: 120000)
 *     policies:                   # per model id or per LLM (adapter id); model wins
 *       claude-opus-4-6: { timeoutMs: 300000 }
 *       OpenAI:          { retry: { attempts: 1 } }
 *
 * Only errors that came FROM the provider (classified by LlmProvider, `err.provider`
 * set) with a status in `retryOn` are retried — never the gateway's own rejections
 * (circuit open, rate limits, budgets, Secure Data), never a provider 401/403 (mapped to
 * 502 PROVIDER_AUTH_FAILED) nor a provider 4xx (400 PROVIDER_REJECTED_REQUEST).
 * Delay: exponential backoff with full jitter, or the provider's Retry-After when it
 * sent one; a Retry-After longer than `maxRetryAfterMs` is not waited (fail fast).
 * The defaults keep what the provider SDKs used to do on their own (2 retries).
 */
const DEFAULT_RETRY = Object.freeze({ attempts: 2, baseMs: 500, maxMs: 8000, maxRetryAfterMs: 20000, retryOn: [429, 502, 503, 504] });
const DEFAULT_TIMEOUT_MS = 600000; // the provider SDKs' own default (10 min)
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120000; // a provider that goes silent mid-answer must not hold the call forever
const NEVER_RETRY = new Set(['PROVIDER_AUTH_FAILED', 'PROVIDER_REJECTED_REQUEST']);

function invalid(message) {
    return new Error(`[routing] ${message}`);
}

function normalizeRetry(raw, where) {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'object') throw invalid(`${where}.retry must be an object`);
    const out = {};
    for (const f of ['attempts', 'baseMs', 'maxMs', 'maxRetryAfterMs']) {
        if (raw[f] === undefined) continue;
        if (!Number.isInteger(raw[f]) || raw[f] < 0) throw invalid(`${where}.retry.${f} must be an integer >= 0`);
        out[f] = raw[f];
    }
    if (raw.retryOn !== undefined) {
        if (!Array.isArray(raw.retryOn) || raw.retryOn.some(s => !Number.isInteger(s))) throw invalid(`${where}.retry.retryOn must be a list of HTTP statuses`);
        out.retryOn = [...raw.retryOn];
    }
    return out;
}

function normalizeTimeout(raw, where) {
    if (raw === undefined || raw === null) return undefined;
    if (!Number.isInteger(raw) || raw <= 0) throw invalid(`${where}.timeoutMs must be a positive integer`);
    return raw;
}

function normalizeIdle(raw, where) {
    if (raw === undefined || raw === null) return undefined;
    if (!Number.isInteger(raw) || raw <= 0) throw invalid(`${where}.streamIdleTimeoutMs must be a positive integer`);
    return raw;
}

module.exports = class LlmRetryPolicy {

    /**
     * @param {object} [routing] - the `routing` config block (defaults + policies)
     * @param {object} [opts]
     * @param {Function} [opts.random=Math.random]
     */
    constructor(routing = {}, { random = Math.random } = {}) {
        this._random = random;
        this._defaults = {
            retry: { ...DEFAULT_RETRY, ...normalizeRetry(routing?.defaults?.retry, 'defaults') },
            timeoutMs: normalizeTimeout(routing?.defaults?.timeoutMs, 'defaults') ?? DEFAULT_TIMEOUT_MS,
            streamIdleTimeoutMs: normalizeIdle(routing?.defaults?.streamIdleTimeoutMs, 'defaults') ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        };
        this._policies = new Map();
        for (const [name, raw] of Object.entries(routing?.policies ?? {})) {
            this._policies.set(name, { retry: normalizeRetry(raw?.retry, `policies.${name}`), timeoutMs: normalizeTimeout(raw?.timeoutMs, `policies.${name}`), streamIdleTimeoutMs: normalizeIdle(raw?.streamIdleTimeoutMs, `policies.${name}`) });
        }
    }

    /** Effective { retry, timeoutMs } for a call: defaults ← LLM policy ← model policy. */
    resolve(adapterId, model) {
        const byAdapter = this._policies.get(adapterId) ?? {};
        const byModel = (model && this._policies.get(model)) ?? {};
        return {
            retry: { ...this._defaults.retry, ...byAdapter.retry, ...byModel.retry },
            timeoutMs: byModel.timeoutMs ?? byAdapter.timeoutMs ?? this._defaults.timeoutMs,
            streamIdleTimeoutMs: byModel.streamIdleTimeoutMs ?? byAdapter.streamIdleTimeoutMs ?? this._defaults.streamIdleTimeoutMs,
        };
    }

    /**
     * Delay before retry number `attempt + 1`, or null when the error must not be retried.
     * @param {Error} err
     * @param {number} attempt - retries done so far (0 for the first failure)
     * @param {object} retry   - resolve().retry
     */
    delayMs(err, attempt, retry) {
        if (attempt >= retry.attempts) return null;
        if (!err?.provider || !retry.retryOn.includes(err.httpStatus)) return null;
        // A 401/403 of the provider is mapped to 502 (the provider key is wrong, not the
        // caller's) — a credentials problem never fixes itself on a retry.
        if (NEVER_RETRY.has(err.code)) return null;
        const retryAfter = retryAfterMs(err);
        if (retryAfter !== null) return retryAfter <= retry.maxRetryAfterMs ? retryAfter : null;
        const cap = Math.min(retry.maxMs, retry.baseMs * 2 ** attempt);
        return Math.round(this._random() * cap); // full jitter
    }
};

function retryAfterMs(err) {
    const raw = err?.headers?.['Retry-After'] ?? err?.headers?.['retry-after'];
    if (raw === undefined || raw === null || raw === '') return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
    const date = Date.parse(raw);
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

module.exports.DEFAULT_RETRY = DEFAULT_RETRY;
module.exports.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
