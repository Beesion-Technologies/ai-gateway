// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const TokenEstimate = require('../../helper/TokenEstimate.js');
const log = require('../../helper/Log.js').get('ModelRouter');

/**
 * ModelRouter — virtual models: a logical name that expands, per call,
 * into an ordered list of real models to try.
 *
 *   routing:
 *     models:
 *       smart:
 *         description: Best quality available
 *         strategy: fallback               # fallback | weighted | least-latency | conditional
 *         targets: [claude-opus-4-6, gpt-4o]
 *       fast:
 *         strategy: weighted
 *         targets:
 *           - { model: claude-haiku-4-5, weight: 70 }
 *           - { model: gpt-4o-mini, weight: 30 }
 *       long-context:
 *         strategy: conditional
 *         rules:
 *           - when: { inputTokensGt: 100000 }
 *             use: [gemini-1.5-pro, claude-sonnet-4-6]
 *           - use: claude-haiku-4-5        # no `when` = default
 *         fallbackOn: [provider_error, circuit_open, timeout]   # default: every category
 *       support-ab:                         # A/B experiment
 *         strategy: experiment
 *         sticky: user                     # user (default) | tenant | request — who always gets the same variant
 *         targets:
 *           - { variant: control, model: claude-sonnet-4-6, weight: 50 }
 *           - { variant: candidate, model: gpt-4o, weight: 50 }
 *   An experiment's assignment is a stable hash of (experiment, user|tenant): the same
 *   caller always gets the same variant (until the weights change); the usage record keeps
 *   `experiment` + `variant`, so /usage/summary?groupBy=variant and feedback compare them.
 *
 * Fallback categories (what makes the pipeline try the next candidate):
 *   provider_error (5xx, unreachable, invalid response) · circuit_open (circuit breaker
 *   open, provider 503/529) · provider_rate_limited (also the caller's Tenant or Account out of
 *   its limit for that LLM: TENANT_ / ACCOUNT_LLM_RATE_LIMITED) · timeout · provider_auth (the
 *   provider rejected the key) · no_api_key (the caller's tenant has no key for that LLM).
 * Never: the gateway's own rejections (rate limits, budgets, Secure Data) — they happen
 * before any candidate — nor a provider 400 (the request itself is the problem).
 */
const STRATEGIES = ['fallback', 'weighted', 'least-latency', 'conditional', 'experiment'];
const STICKY = ['user', 'tenant', 'request'];
const CATEGORIES = ['provider_error', 'circuit_open', 'provider_rate_limited', 'timeout', 'provider_auth', 'no_api_key'];
const CATEGORY_OF_CODE = {
    PROVIDER_ERROR: 'provider_error', PROVIDER_UNREACHABLE: 'provider_error', INVALID_PROVIDER_RESPONSE: 'provider_error', LLM_NOT_REGISTERED: 'provider_error',
    PROVIDER_UNAVAILABLE: 'circuit_open',
    MODEL_DISABLED: 'circuit_open', // taken out of service by an operator (llmAvailability): like a breaker held open
    PROVIDER_RATE_LIMITED: 'provider_rate_limited',
    TENANT_LLM_RATE_LIMITED: 'provider_rate_limited', // the Tenant's limit for this LLM (TenantLlmLimiter): another LLM may still serve it
    ACCOUNT_LLM_RATE_LIMITED: 'provider_rate_limited', // the same, the Account's limit for this LLM
    PROVIDER_TIMEOUT: 'timeout',
    PROVIDER_AUTH_FAILED: 'provider_auth',
};
const EWMA_ALPHA = 0.3;

function invalid(name, message) {
    return new Error(`[routing] model "${name}": ${message}`);
}

function modelList(value, name, where) {
    const list = Array.isArray(value) ? value : [value];
    if (!list.length || list.some(m => typeof m !== 'string' || !m)) throw invalid(name, `${where} must be a model id or a list of model ids`);
    return list;
}

function normalize(name, raw) {
    if (!/^[A-Za-z0-9._:/-]{1,100}$/.test(name)) throw invalid(name, 'invalid name');
    const strategy = raw?.strategy ?? 'fallback';
    if (!STRATEGIES.includes(strategy)) throw invalid(name, `strategy must be one of ${STRATEGIES.join(', ')}`);
    const fallbackOn = raw?.fallbackOn ?? CATEGORIES;
    if (!Array.isArray(fallbackOn) || fallbackOn.some(c => !CATEGORIES.includes(c))) throw invalid(name, `fallbackOn must be a subset of ${CATEGORIES.join(', ')}`);
    const def = { name, description: raw?.description ?? null, strategy, fallbackOn: new Set(fallbackOn), targets: [], rules: [], sticky: raw?.sticky ?? 'user' };
    if (strategy === 'experiment' && !STICKY.includes(def.sticky)) throw invalid(name, `sticky must be one of ${STICKY.join(', ')}`);
    if (strategy === 'conditional') {
        if (!Array.isArray(raw?.rules) || !raw.rules.length) throw invalid(name, 'a conditional model needs rules');
        def.rules = raw.rules.map((r, i) => ({ when: r?.when ?? null, use: modelList(r?.use, name, `rules[${i}].use`) }));
        if (def.rules.some(r => r.when && typeof r.when !== 'object')) throw invalid(name, 'rules[].when must be an object');
    } else {
        if (!Array.isArray(raw?.targets) || !raw.targets.length) throw invalid(name, 'needs targets');
        def.targets = raw.targets.map((t, i) => {
            const target = typeof t === 'string' ? { model: t } : t;
            if (typeof target?.model !== 'string' || !target.model) throw invalid(name, `targets[${i}].model is required`);
            const weight = target.weight ?? 1;
            if (!Number.isFinite(weight) || weight < 0) throw invalid(name, `targets[${i}].weight must be >= 0`);
            return { model: target.model, weight, variant: target.variant ?? target.model };
        });
        if (strategy === 'experiment' && new Set(def.targets.map(t => t.variant)).size !== def.targets.length) throw invalid(name, 'experiment variants must have distinct names');
    }
    return def;
}

module.exports = class ModelRouter {

    /**
     * @param {object} [models] - routing.models
     * @param {object} deps
     * @param {object} deps.llmProvider - resolves the real models of the targets
     * @param {Function} [deps.random=Math.random]
     */
    constructor(models = {}, { llmProvider, random = Math.random } = {}) {
        this._llmProvider = llmProvider;
        this._random = random;
        this._models = new Map(Object.entries(models ?? {}).map(([name, raw]) => [name, normalize(name, raw)]));
        this._latency = new Map(); // "adapterId|model" → EWMA ms
    }

    get size() { return this._models.size; }

    /**
     * Replaces every virtual model at once (runtime config). Validates first: an invalid
     * definition throws and the current ones stay. Also updates LlmProvider's index (/v1/models,
     * resolveModel), which rejects names of real models.
     */
    setModels(models = {}) {
        const next = new Map(Object.entries(models ?? {}).map(([name, raw]) => [name, normalize(name, raw)]));
        const previous = this._models;
        this._models = next;
        try {
            this._llmProvider?.setVirtualModels?.(this.definitions());
        } catch (err) {
            this._models = previous;
            throw Object.assign(err, { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
        }
    }

    isVirtual(name) {
        return typeof name === 'string' && this._models.has(name);
    }

    /** Every model id a virtual model may route to (for listings and visibility). */
    targetsOf(name) {
        const def = this._models.get(name);
        if (!def) return [];
        return def.strategy === 'conditional' ? [...new Set(def.rules.flatMap(r => r.use))] : def.targets.map(t => t.model);
    }

    /** name → target model ids, for LlmProvider.setVirtualModels(). */
    definitions() {
        return new Map([...this._models.keys()].map(name => [name, { description: this._models.get(name).description, targets: this.targetsOf(name) }]));
    }

    /**
     * Ordered candidates for one call: [{ adapterId, model }] (model = as the provider
     * expects it). Targets that don't resolve to a registered LLM are skipped.
     * @param {string} name
     * @param {object} ctx - CallContext (request, caller, stream)
     */
    candidates(name, ctx) {
        const def = this._models.get(name);
        if (!def) return [];
        let ordered;
        switch (def.strategy) {
            case 'weighted': ordered = this._weighted(def.targets); break;
            case 'least-latency': ordered = this._byLatency(def.targets); break;
            case 'conditional': ordered = this._conditional(def.rules, ctx); break;
            case 'experiment': ordered = this._experiment(def, ctx); break;
            default: ordered = def.targets.map(t => t.model);
        }
        const out = [];
        for (const model of ordered) {
            const target = this._llmProvider.resolveModel(model);
            if (!target || target.virtual) {
                log.warn(`virtual model "${name}": target "${model}" is not a registered model — skipped`);
                continue;
            }
            if (!out.some(c => c.adapterId === target.adapterId && c.model === target.providerModel)) out.push({ adapterId: target.adapterId, model: target.providerModel });
        }
        return out;
    }

    /** Whether choosing this model's candidates needs the caller's tenant (experiment, sticky: tenant). */
    needsCaller(name) {
        const def = this._models.get(name);
        return Boolean(def && def.strategy === 'experiment' && def.sticky === 'tenant');
    }

    /** Whether an error lets the call fall back to the next candidate. */
    fallbackAllowed(name, err, category = null) {
        const def = this._models.get(name);
        if (!def) return false;
        const c = category ?? CATEGORY_OF_CODE[err?.code] ?? null;
        return c !== null && def.fallbackOn.has(c);
    }

    /** Feeds least-latency routing (EWMA per real model, per replica). */
    observe(adapterId, model, latencyMs) {
        if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
        const key = `${adapterId}|${model}`;
        const prev = this._latency.get(key);
        this._latency.set(key, prev === undefined ? latencyMs : prev + EWMA_ALPHA * (latencyMs - prev));
    }

    // ─── Strategies ──────────────────────────────────────────────────────────

    _weighted(targets) {
        const total = targets.reduce((s, t) => s + t.weight, 0);
        if (total <= 0) return targets.map(t => t.model);
        let pick = this._random() * total;
        let chosen = targets[targets.length - 1];
        for (const t of targets) {
            if (pick < t.weight) { chosen = t; break; }
            pick -= t.weight;
        }
        const rest = targets.filter(t => t !== chosen).sort((a, b) => b.weight - a.weight);
        return [chosen, ...rest].map(t => t.model);
    }

    /**
     * Stable assignment: hash(experiment, who) → a point in [0, total weight). The chosen
     * variant goes first (the others stay as fallback candidates); ctx.experiment records it.
     */
    _experiment(def, ctx) {
        const who = def.sticky === 'tenant' ? (ctx?.caller?.tenantId ?? ctx?.username)
            : def.sticky === 'request' ? null
                : ctx?.username;
        const total = def.targets.reduce((s, t) => s + t.weight, 0);
        let point;
        if (who && total > 0) {
            const h = require('crypto').createHash('sha256').update(`${def.name}:${who}`).digest();
            point = (h.readUInt32BE(0) / 0x100000000) * total;
        } else {
            point = this._random() * total;
        }
        let chosen = def.targets[def.targets.length - 1];
        for (const t of def.targets) {
            if (point < t.weight) { chosen = t; break; }
            point -= t.weight;
        }
        if (ctx) ctx.experiment = { name: def.name, variant: chosen.variant };
        return [chosen, ...def.targets.filter(t => t !== chosen)].map(t => t.model);
    }

    _byLatency(targets) {
        const latencyOf = (model) => {
            const target = this._llmProvider.resolveModel(model);
            // Unknown latency sorts first, so every target gets measured.
            return target ? (this._latency.get(`${target.adapterId}|${target.providerModel}`) ?? -1) : Infinity;
        };
        return [...targets].sort((a, b) => latencyOf(a.model) - latencyOf(b.model)).map(t => t.model);
    }

    _conditional(rules, ctx) {
        const facts = {
            inputTokens: TokenEstimate.of(ctx?.request ?? {}).inputTokens,
            stream: Boolean(ctx?.stream),
            hasTools: Boolean(ctx?.request?.tools?.length),
            tenantId: ctx?.caller?.tenantId ?? null,
        };
        for (const rule of rules) {
            if (!rule.when || matches(rule.when, facts)) return rule.use;
        }
        return [];
    }
};

function matches(when, facts) {
    if (when.inputTokensGt !== undefined && !(facts.inputTokens > when.inputTokensGt)) return false;
    if (when.inputTokensLt !== undefined && !(facts.inputTokens < when.inputTokensLt)) return false;
    if (when.stream !== undefined && facts.stream !== when.stream) return false;
    if (when.hasTools !== undefined && facts.hasTools !== when.hasTools) return false;
    if (when.tenants !== undefined && !(Array.isArray(when.tenants) && when.tenants.includes(facts.tenantId))) return false;
    return true;
}

module.exports.CATEGORIES = CATEGORIES;
module.exports.STRATEGIES = STRATEGIES;
