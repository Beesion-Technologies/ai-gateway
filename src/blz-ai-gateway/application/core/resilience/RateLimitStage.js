// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const TokenEstimate = require('../../helper/TokenEstimate.js');
const RateLimitRule = require('./RateLimitRule.js');
const log = require('../../helper/Log.js').get('RateLimitStage');

/**
 * RateLimitStage — per-consumer rate limits on every LLM call.
 *
 * before: takes 1 request (rpm) and the estimated tokens (tpm) from every bucket
 *   that applies to the caller (RateLimitRule.applicable); an empty one → 429
 *   RATE_LIMIT_EXCEEDED with the same headers OpenAI sends (Retry-After,
 *   x-ratelimit-limit/remaining/reset-requests|tokens), so SDKs back off by themselves.
 *   Runs before FinOps admission, Secure Data and key decryption.
 * after: puts back / takes the difference between the estimated and real tokens.
 * onError: gives the estimated tokens back (the request itself stays counted).
 */
module.exports = class RateLimitStage {

    /**
     * @param {object} deps
     * @param {object[]} deps.rules            - RateLimitRule.normalize() output
     * @param {object} deps.bucketStore        - ITokenBucketStore
     * @param {object} deps.callerDirectory    - CallerDirectory
     * @param {string} [deps.prefix='gw:ratelimit:']
     * @param {object} [deps.telemetry]
     * @param {'open'|'closed'} [deps.failMode='open']
     */
    constructor({ rules, bucketStore, callerDirectory, prefix = 'gw:ratelimit:', telemetry = null, failMode = 'open' }) {
        this._rules = rules;
        this._store = bucketStore;
        this._directory = callerDirectory;
        this._prefix = prefix;
        this._telemetry = telemetry;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
        this.name = 'rateLimit';
    }

    /** Runtime config: RateLimitRule.normalize() output; [] turns rate limiting off. */
    setRules(rules, failMode = this._failMode) {
        this._rules = rules;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
    }

    async before(ctx) {
        const who = await this._directory.identify(ctx);
        const applicable = RateLimitRule.applicable(this._rules, who);
        if (!applicable.length) return;
        const estimatedTokens = TokenEstimate.of(ctx.request ?? {}).totalTokens;
        const entries = [];
        for (const { rule, scopeValue } of applicable) {
            const base = `${this._prefix}${rule.scope}:${encodeURIComponent(scopeValue)}`;
            if (rule.rpm) entries.push({ kind: 'requests', rule, scopeValue, key: `${base}:rpm`, capacity: rule.rpm, refillPerSecond: rule.rpm / 60, cost: 1 });
            if (rule.tpm) entries.push({ kind: 'tokens', rule, scopeValue, key: `${base}:tpm`, capacity: rule.tpm, refillPerSecond: rule.tpm / 60, cost: estimatedTokens });
        }
        let result;
        try {
            result = await this._store.take(entries);
        } catch (err) {
            this._metric('ratelimit.store_errors', {});
            if (this._failMode === 'closed') throw new GatewayError(503, 'RATE_LIMITS_UNAVAILABLE', 'rate limits are temporarily unavailable', { cause: err });
            log.error(`rate limit store failed (failMode open: call allowed): ${err.message}`);
            return;
        }
        if (!result.ok) throw this._rejection(entries, result);
        ctx.rateLimit = { entries: entries.filter(e => e.kind === 'tokens'), estimatedTokens };
    }

    async after(ctx) {
        const reserved = ctx.rateLimit;
        if (!reserved?.entries.length) return;
        const delta = reserved.estimatedTokens - TokenEstimate.actual(ctx.response?.usage ?? {});
        if (delta === 0) return;
        await Promise.all(reserved.entries.map(e => this._store.adjust(e, delta).catch(err => log.warn(`tpm reconcile failed: ${err.message}`))));
    }

    async onError(ctx) {
        const reserved = ctx.rateLimit;
        if (!reserved?.entries.length) return;
        ctx.rateLimit = null;
        await Promise.all(reserved.entries.map(e => this._store.adjust(e, reserved.estimatedTokens).catch(() => { })));
    }

    _rejection(entries, result) {
        const hit = entries[result.index];
        const seconds = GatewayError.retryAfterSeconds(result.retryAfterMs);
        this._metric('ratelimit.rejected', { scope_type: hit.rule.scope, type: hit.kind });
        const headers = {
            'Retry-After': seconds,
            [`x-ratelimit-limit-${hit.kind}`]: String(hit.capacity),
            [`x-ratelimit-remaining-${hit.kind}`]: String(Math.max(0, result.remaining)),
            [`x-ratelimit-reset-${hit.kind}`]: `${seconds}s`,
        };
        const unit = hit.kind === 'requests' ? 'requests' : 'tokens';
        return new GatewayError(429, 'RATE_LIMIT_EXCEEDED',
            `rate limit exceeded: ${hit.capacity} ${unit} per minute for ${hit.rule.scope}${hit.rule.scope === 'global' ? '' : ` "${hit.scopeValue}"`} — retry in ${seconds}s`,
            { headers, details: { scope: hit.rule.scope, type: hit.kind, limit: hit.capacity, retryAfterMs: result.retryAfterMs } });
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks the call */ }
    }
};
