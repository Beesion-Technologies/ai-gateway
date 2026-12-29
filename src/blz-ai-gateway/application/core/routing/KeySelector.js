// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const log = require('../../helper/Log.js').get('KeySelector');

/**
 * KeySelector — picks which of an LLM's API keys a call uses.
 *
 * Weighted random among the enabled keys that are not cooling down. A key
 * cools down when the provider answers with it:
 *   429 → for the provider's Retry-After (default 30 s);
 *   401/403 (PROVIDER_AUTH_FAILED) → 10 min, logged — the key is likely revoked;
 *     it is not disabled in the Tenant (no automatic config changes).
 * If every key is cooling down, the one that recovers first is used anyway.
 *
 * Cooldowns are per replica (in memory). Each key has a `keyRef` — a short hash
 * of the key itself, never the key — so the same key shared by two tenants is
 * one entry, and LlmProvider keeps one circuit breaker per keyRef.
 */
const RATE_LIMIT_COOLDOWN_MS = 30000;
const AUTH_COOLDOWN_MS = 10 * 60 * 1000;

module.exports = class KeySelector {

    constructor({ random = Math.random, now = Date.now } = {}) {
        this._random = random;
        this._now = now;
        this._cooldowns = new Map(); // keyRef → until (ms)
    }

    /** Non-secret id of an API key. */
    static keyRef(apiKey) {
        return `k_${crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 12)}`;
    }

    /**
     * @param {{ keyId: string, apiKey: string, weight?: number }[]} keys - enabled keys
     * @returns {{ keyId: string, apiKey: string, keyRef: string, region: string|null }|null}
     */
    pick(keys) {
        if (!keys?.length) return null;
        const now = this._now();
        const withRef = keys.map(k => ({ ...k, keyRef: KeySelector.keyRef(k.apiKey), weight: Number.isFinite(k.weight) && k.weight > 0 ? k.weight : 1 }));
        const available = withRef.filter(k => (this._cooldowns.get(k.keyRef) ?? 0) <= now);
        if (!available.length) {
            const soonest = withRef.reduce((a, b) => ((this._cooldowns.get(a.keyRef) ?? 0) <= (this._cooldowns.get(b.keyRef) ?? 0) ? a : b));
            return { keyId: soonest.keyId, apiKey: soonest.apiKey, keyRef: soonest.keyRef, region: soonest.region ?? null, ...(soonest.baseUrl ? { baseUrl: soonest.baseUrl } : {}) };
        }
        const total = available.reduce((s, k) => s + k.weight, 0);
        let r = this._random() * total;
        for (const k of available) {
            if (r < k.weight) return { keyId: k.keyId, apiKey: k.apiKey, keyRef: k.keyRef, region: k.region ?? null, ...(k.baseUrl ? { baseUrl: k.baseUrl } : {}) };
            r -= k.weight;
        }
        const last = available[available.length - 1];
        return { keyId: last.keyId, apiKey: last.apiKey, keyRef: last.keyRef, region: last.region ?? null, ...(last.baseUrl ? { baseUrl: last.baseUrl } : {}) };
    }

    /** Called with the outcome of a provider call made with `keyRef`. */
    report(keyRef, err) {
        if (!keyRef || !err?.provider) return;
        if (err.code === 'PROVIDER_RATE_LIMITED') {
            const retryAfter = Number(err.headers?.['Retry-After']);
            this._cooldowns.set(keyRef, this._now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : RATE_LIMIT_COOLDOWN_MS));
        } else if (err.code === 'PROVIDER_AUTH_FAILED') {
            this._cooldowns.set(keyRef, this._now() + AUTH_COOLDOWN_MS);
            log.warn(`provider ${err.provider} rejected API key ${keyRef} (${err.upstreamStatus}) — set aside for ${AUTH_COOLDOWN_MS / 60000} min; check or replace it`);
        }
    }

    /** Keys of this replica set aside right now (GET /admin/resilience). @returns {{ keyRef, cooldownMs }[]} */
    status() {
        const now = this._now();
        return [...this._cooldowns.entries()].filter(([, until]) => until > now).map(([keyRef, until]) => ({ keyRef, cooldownMs: until - now }));
    }

    /** @returns {number} ms until the key is usable again (0 = now). */
    cooldownMs(keyRef) {
        return Math.max(0, (this._cooldowns.get(keyRef) ?? 0) - this._now());
    }
};
