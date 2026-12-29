// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const TokenEstimate = require('../../helper/TokenEstimate.js');
const log = require('../../helper/Log.js').get('ProviderLimiter');

/**
 * ProviderLimiter — what the gateway may send to each provider: RPM and TPM per LLM and model,
 * counted per provider API key (that is what the provider limits and bills), on the shared
 * token bucket store (persistence.usecases.rateLimit: Redis) — so the limit holds for the whole
 * cluster, not per pod. Editable at runtime (runtime config section `providerLimits`).
 *
 *   providerLimits:
 *     failMode: open                         # store down: open (default) → allowed | closed → 503
 *     rules:
 *       - { adapter: OpenAI, rpm: 500, tpm: 200000 }            # every OpenAI model, one bucket per model and key
 *       - { adapter: OpenAI, model: gpt-4o, rpm: 5000, tpm: 800000 }   # the model's own limit wins
 *
 * Checked by LlmCallPipeline right before each provider attempt (after the key is chosen), so a
 * fallback or a retry on another key counts against that target. Over it → 429
 * PROVIDER_RATE_LIMITED + Retry-After — the same code as a provider 429, so virtual models fall
 * back on it — without touching the circuit breaker (the provider was never called).
 * TPM takes the request's token estimate (TokenEstimate) and is reconciled with the real usage.
 * A model covered by a rule skips LlmProvider's per-replica limiter (BEE_AI_RATE_LIMIT_RPM).
 */
class ProviderLimiter {

    static normalize(raw = {}) {
        const cfg = raw ?? {};
        const rules = cfg.rules ?? [];
        if (!Array.isArray(rules)) throw invalid('rules must be a list');
        const out = rules.map((r, i) => {
            const where = `rules[${i}]`;
            if (!r || typeof r.adapter !== 'string' || !r.adapter) throw invalid(`${where}.adapter is required`);
            // Absent, null (and '' for model) mean "not set": null is what normalize() itself returns, so a
            // normalized config passes again — RuntimeConfigStore validates a section, then applies the result.
            if (r.model != null && r.model !== '' && typeof r.model !== 'string') throw invalid(`${where}.model must be a string`);
            if (r.rpm == null && r.tpm == null) throw invalid(`${where} needs rpm and/or tpm`);
            for (const f of ['rpm', 'tpm']) if (r[f] != null && !(Number.isInteger(r[f]) && r[f] > 0)) throw invalid(`${where}.${f} must be a positive integer`);
            return { adapter: r.adapter, model: r.model || null, rpm: r.rpm ?? null, tpm: r.tpm ?? null };
        });
        return { rules: out, failMode: cfg.failMode === 'closed' ? 'closed' : 'open' };
    }

    constructor({ config = {}, bucketStore, prefix = 'gw:ratelimit:', telemetry = null, now = Date.now }) {
        if (!bucketStore) throw new Error('[ProviderLimiter] bucketStore is required');
        this._store = bucketStore;
        this._prefix = prefix;
        this._telemetry = telemetry;
        this._now = now;
        this._seen = new Map(); // bucket key → { adapter, model, keyRef, kind, capacity, refillPerSecond, lastAt } (for status)
        this.setConfig(config);
    }

    setConfig(config) {
        const { rules, failMode } = ProviderLimiter.normalize(config);
        this._rules = rules;
        this._failMode = failMode;
    }

    get size() { return this._rules.length; }

    /** The rule for a model: its own, else the LLM-wide one. */
    rule(adapterId, model) {
        return this._rules.find(r => r.adapter === adapterId && r.model === model)
            ?? this._rules.find(r => r.adapter === adapterId && r.model === null) ?? null;
    }

    /** Whether LlmProvider's per-replica limiter should step aside for this model. */
    covers(adapterId, model) {
        return Boolean(this.rule(adapterId, model));
    }

    _entries(rule, adapterId, model, keyRef, tokens) {
        const base = `${this._prefix}provider:${adapterId}:${model ?? 'default'}:${keyRef ?? 'default'}`;
        const out = [];
        if (rule.rpm) out.push({ kind: 'rpm', key: `${base}:rpm`, capacity: rule.rpm, refillPerSecond: rule.rpm / 60, cost: 1 });
        if (rule.tpm) out.push({ kind: 'tpm', key: `${base}:tpm`, capacity: rule.tpm, refillPerSecond: rule.tpm / 60, cost: Math.max(1, Math.min(tokens, rule.tpm)) });
        return out;
    }

    /**
     * Takes one request (+ estimated tokens) for the attempt, or throws 429.
     * @returns {Promise<object|null>} reservation for reconcile()
     */
    async take(request, keyRef = null) {
        const adapterId = request?.llm?.id;
        const model = request?.llm?.model ?? null;
        const rule = this.rule(adapterId, model);
        if (!rule) return null;
        const tokens = rule.tpm ? TokenEstimate.of(request).totalTokens : 0;
        const entries = this._entries(rule, adapterId, model, keyRef, tokens);
        for (const e of entries) this._seen.set(e.key, { adapter: adapterId, model, keyRef, kind: e.kind, capacity: e.capacity, refillPerSecond: e.refillPerSecond, lastAt: this._now() });
        if (this._seen.size > 2000) this._seen.delete(this._seen.keys().next().value);
        let result;
        try {
            result = await this._store.take(entries.map(({ key, capacity, refillPerSecond, cost }) => ({ key, capacity, refillPerSecond, cost })));
        } catch (err) {
            this._metric('provider.limit_store_errors', { provider: adapterId });
            if (this._failMode === 'closed') throw new GatewayError(503, 'PROVIDER_LIMITS_UNAVAILABLE', 'provider rate limits are temporarily unavailable', { cause: err });
            log.error(`provider limit store failed (failMode open: call allowed): ${err.message}`);
            return null;
        }
        if (!result.ok) {
            const hit = entries[result.index];
            const seconds = GatewayError.retryAfterSeconds(result.retryAfterMs);
            this._metric('provider.limited', { provider: adapterId, model, type: hit.kind });
            throw new GatewayError(429, 'PROVIDER_RATE_LIMITED',
                `provider limit reached for ${adapterId}/${model ?? 'default'}: ${hit.capacity} ${hit.kind === 'rpm' ? 'requests' : 'tokens'} per minute — retry in ${seconds}s`,
                { headers: { 'Retry-After': seconds }, details: { provider: adapterId, model, limit: hit.capacity, type: hit.kind, local: true } });
        }
        const tpm = entries.find(e => e.kind === 'tpm');
        return tpm ? { entry: tpm, estimated: tpm.cost } : null;
    }

    /** Gives back (or takes) the difference between the estimate and the real usage. */
    async reconcile(reservation, usage) {
        if (!reservation) return;
        const actual = TokenEstimate.actual(usage ?? {});
        const delta = reservation.estimated - actual;
        if (!delta) return;
        try { await this._store.adjust(reservation.entry, delta); } catch { /* best effort */ }
    }

    /** Buckets used by this replica, with their current level (GET /admin/resilience). */
    async status() {
        const out = [];
        for (const [key, s] of this._seen) {
            let available = null;
            try { available = await this._store.adjust({ key, capacity: s.capacity, refillPerSecond: s.refillPerSecond }, 0); } catch { /* unknown */ }
            out.push({ provider: s.adapter, model: s.model, keyRef: s.keyRef, type: s.kind, limit: s.capacity, available, lastUsedAt: new Date(s.lastAt).toISOString() });
        }
        return out;
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks */ }
    }
}

function invalid(msg) {
    return Object.assign(new Error(`[providerLimits] ${msg}`), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
}

module.exports = ProviderLimiter;
