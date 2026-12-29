// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const TokenEstimate = require('../../helper/TokenEstimate.js');
const log = require('../../helper/Log.js').get('TenantLlmLimiter');

/**
 * TenantLlmLimiter — how much each Tenant may use of each LLM: RPM and TPM set on the
 * Tenant's LLM entry (`PUT /tenants/{id}/llms/{adapterId}/limits`), next to its keys.
 *
 *   limits: { rpm: 1000, tpm: 2000000,                 # the whole LLM, every model together
 *             models: { gpt-4o: { rpm: 100 } } }       # one model (counted in the LLM total too)
 *
 * Checked by LlmCallPipeline for each candidate, once its LLM and model are known (after the
 * key is resolved), so a virtual model moves on to its next candidate when the Tenant has used
 * up this LLM: 429 TENANT_LLM_RATE_LIMITED (fallback category provider_rate_limited) with the
 * same headers as RateLimitStage. Buckets are per Tenant + LLM (+ model), on the shared token
 * bucket store (persistence.usecases.rateLimit): the limit holds for the whole cluster.
 * TPM takes the request's estimate and is reconciled with the real usage; a failed call gives
 * the estimated tokens back (the request stays counted).
 *
 * The same per Account (`PUT /accounts/{id}/llms/{adapterId}/limits`, stored in the Account's
 * `llmLimits[adapterId]`; an Account holds no keys, its LLMs are its Tenant's): an Account's
 * limit counts only its own users' calls, on top of the Tenant's. Both are taken in one atomic
 * store call, so a refused call takes nothing: 429 ACCOUNT_LLM_RATE_LIMITED for the Account's.
 *
 * Tenants and Accounts are cached per replica for `ttlMs`; invalidate(tenantId) /
 * invalidateAccount(accountId) after a change here. A caller without a Tenant/Account, or
 * without limits on that LLM, is not limited here.
 */
class TenantLlmLimiter {

    /**
     * Validates a Tenant LLM's `limits`. null / undefined / {} → null (no limits).
     * @returns {{ rpm: number|null, tpm: number|null, models: object }|null}
     */
    static normalize(raw) {
        if (raw === null || raw === undefined) return null;
        if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('limits must be an object');
        const top = pair(raw, 'limits');
        const models = {};
        if (raw.models !== undefined && raw.models !== null) {
            if (typeof raw.models !== 'object' || Array.isArray(raw.models)) throw invalid('limits.models must be an object { model: { rpm, tpm } }');
            for (const [model, value] of Object.entries(raw.models)) {
                if (!model) throw invalid('limits.models: empty model id');
                if (!value || typeof value !== 'object') throw invalid(`limits.models.${model} must be an object`);
                const p = pair(value, `limits.models.${model}`);
                if (p.rpm === null && p.tpm === null) throw invalid(`limits.models.${model} needs rpm and/or tpm`);
                models[model] = p;
            }
        }
        if (top.rpm === null && top.tpm === null && !Object.keys(models).length) return null;
        return { rpm: top.rpm, tpm: top.tpm, models };
    }

    /**
     * @param {object} deps
     * @param {(tenantId: string) => Promise<object|null>} deps.tenantLookup - the Tenant (with `llms`)
     * @param {object} deps.callerDirectory - CallerDirectory (who is calling: tenantId)
     * @param {object} deps.bucketStore     - ITokenBucketStore
     */
    constructor({ tenantLookup, callerDirectory, bucketStore, accountLookup = null, prefix = 'gw:ratelimit:', telemetry = null, failMode = 'open', ttlMs = 30000, now = Date.now }) {
        if (!tenantLookup) throw new Error('[TenantLlmLimiter] tenantLookup is required');
        if (!callerDirectory) throw new Error('[TenantLlmLimiter] callerDirectory is required');
        if (!bucketStore) throw new Error('[TenantLlmLimiter] bucketStore is required');
        this._lookup = tenantLookup;
        this._accountLookup = accountLookup;
        this._directory = callerDirectory;
        this._store = bucketStore;
        this._prefix = prefix;
        this._telemetry = telemetry;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
        this._ttlMs = ttlMs;
        this._now = now;
        this._cache = new Map(); // tenantId → { value: tenant, expires }
        this._accountCache = new Map(); // accountId → { value: account, expires }
    }

    /** Forgets cached Tenants (one, or all). */
    invalidate(tenantId = null) {
        if (tenantId) this._cache.delete(tenantId);
        else this._cache.clear();
    }

    /** Forgets cached Accounts (one, or all). */
    invalidateAccount(accountId = null) {
        if (accountId) this._accountCache.delete(accountId);
        else this._accountCache.clear();
    }

    /** The limits of a Tenant's LLM entry, or null. */
    static limitsOf(tenant, adapterId) {
        const entry = tenant?.llms?.[adapterId];
        if (!entry || typeof entry !== 'object' || !entry.limits) return null;
        try { return TenantLlmLimiter.normalize(entry.limits); } catch { return null; }
    }

    /** The limits an Account set for an LLM (`llmLimits[adapterId]`), or null. */
    static accountLimitsOf(account, adapterId) {
        const raw = account?.llmLimits?.[adapterId];
        if (!raw) return null;
        try { return TenantLlmLimiter.normalize(raw); } catch { return null; }
    }

    /**
     * Takes one request (+ estimated tokens) for this candidate, or throws 429.
     * @param {object} ctx      - the pipeline CallContext (caller)
     * @param {object} request  - the candidate's request (llm.id / llm.model)
     * @returns {Promise<{ entries: object[] }|null>} reservation (the TPM entries, each with its cost) for reconcile()/refund()
     */
    async take(ctx, request) {
        const adapterId = request?.llm?.id;
        const model = request?.llm?.model ?? null;
        if (!adapterId) return null;
        let who;
        try {
            who = await this._directory.identify(ctx);
        } catch (err) {
            log.warn(`caller lookup failed (call not limited per tenant/account LLM): ${err.message}`);
            return null;
        }
        const tenantId = who?.tenantId ?? null;
        const accountId = who?.accountId ?? null;
        const owners = [];
        if (tenantId) {
            try {
                const limits = TenantLlmLimiter.limitsOf(await this._cached(this._cache, tenantId, this._lookup), adapterId);
                if (limits) owners.push({ scope: 'tenant', id: tenantId, limits });
            } catch (err) {
                log.warn(`tenant lookup failed (call not limited by tenant): ${err.message}`);
            }
        }
        if (accountId && this._accountLookup) {
            try {
                const limits = TenantLlmLimiter.accountLimitsOf(await this._cached(this._accountCache, accountId, this._accountLookup), adapterId);
                if (limits) owners.push({ scope: 'account', id: accountId, limits });
            } catch (err) {
                log.warn(`account lookup failed (call not limited by account): ${err.message}`);
            }
        }
        if (!owners.length) return null;
        const entries = [];
        for (const owner of owners) {
            const limits = owner.limits;
            const modelLimits = model ? limits.models[model] ?? null : null;
            const tokens = (limits.tpm || modelLimits?.tpm) ? TokenEstimate.of(request).totalTokens : 0;
            const base = `${this._prefix}${owner.scope}-llm:${encodeURIComponent(owner.id)}:${encodeURIComponent(adapterId)}`;
            add(entries, `${base}:*`, limits, tokens, null, owner);
            if (modelLimits) add(entries, `${base}:${encodeURIComponent(model)}`, modelLimits, tokens, model, owner);
        }
        if (!entries.length) return null;
        let result;
        try {
            result = await this._store.take(entries.map(({ key, capacity, refillPerSecond, cost }) => ({ key, capacity, refillPerSecond, cost })));
        } catch (err) {
            this._metric('ratelimit.store_errors', { scope_type: 'tenant_llm' });
            if (this._failMode === 'closed') throw new GatewayError(503, 'RATE_LIMITS_UNAVAILABLE', 'rate limits are temporarily unavailable', { cause: err });
            log.error(`rate limit store failed (failMode open: call allowed): ${err.message}`);
            return null;
        }
        if (!result.ok) throw this._rejection(entries[result.index], result, tenantId, accountId, adapterId, model);
        const tpm = entries.filter(e => e.kind === 'tokens');
        return tpm.length ? { entries: tpm } : null;
    }

    /** Gives back (or takes) the difference between the estimate and the real usage. */
    async reconcile(reservation, usage) {
        if (!reservation) return;
        const actual = TokenEstimate.actual(usage ?? {});
        await Promise.all(reservation.entries
            .filter(e => e.cost !== actual)
            .map(e => this._store.adjust(e, e.cost - actual).catch(err => log.warn(`tpm reconcile failed: ${err.message}`))));
    }

    /** The call failed: the estimated tokens go back (the request stays counted). */
    async refund(reservation) {
        if (!reservation) return;
        await Promise.all(reservation.entries.map(e => this._store.adjust(e, e.cost).catch(() => { })));
    }

    async _cached(cache, id, lookup) {
        const hit = cache.get(id);
        if (hit && hit.expires > this._now()) return hit.value;
        const value = await lookup(id);
        cache.set(id, { value, expires: this._now() + this._ttlMs });
        if (cache.size > 10000) cache.delete(cache.keys().next().value);
        return value;
    }

    _rejection(hit, result, tenantId, accountId, adapterId, model) {
        const seconds = GatewayError.retryAfterSeconds(result.retryAfterMs);
        const scope = hit.owner.scope;
        this._metric('ratelimit.rejected', { scope_type: `${scope}_llm`, type: hit.kind, provider: adapterId });
        const target = hit.model ? `${adapterId}/${hit.model}` : adapterId;
        return new GatewayError(429, scope === 'account' ? 'ACCOUNT_LLM_RATE_LIMITED' : 'TENANT_LLM_RATE_LIMITED',
            `rate limit exceeded: ${hit.capacity} ${hit.kind} per minute of ${target} for ${scope} "${hit.owner.id}" — retry in ${seconds}s`,
            {
                headers: {
                    'Retry-After': seconds,
                    [`x-ratelimit-limit-${hit.kind}`]: String(hit.capacity),
                    [`x-ratelimit-remaining-${hit.kind}`]: String(Math.max(0, result.remaining ?? 0)),
                    [`x-ratelimit-reset-${hit.kind}`]: `${seconds}s`,
                },
                details: { scope, tenantId, ...(scope === 'account' ? { accountId } : {}), provider: adapterId, model: hit.model ?? null, requestedModel: model, type: hit.kind, limit: hit.capacity, retryAfterMs: result.retryAfterMs },
            });
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks the call */ }
    }
}

function add(entries, base, limits, tokens, model, owner) {
    if (limits.rpm) entries.push({ kind: 'requests', model, owner, key: `${base}:rpm`, capacity: limits.rpm, refillPerSecond: limits.rpm / 60, cost: 1 });
    if (limits.tpm) entries.push({ kind: 'tokens', model, owner, key: `${base}:tpm`, capacity: limits.tpm, refillPerSecond: limits.tpm / 60, cost: Math.max(1, Math.min(tokens, limits.tpm)) });
}

function pair(raw, where) {
    const out = {};
    for (const f of ['rpm', 'tpm']) {
        const v = raw[f];
        if (v === undefined || v === null || v === '') { out[f] = null; continue; }
        if (!Number.isInteger(v) || v <= 0) throw invalid(`${where}.${f} must be a positive integer`);
        out[f] = v;
    }
    return out;
}

function invalid(msg) {
    return Object.assign(new Error(`[tenant llm limits] ${msg}`), { httpStatus: 400, code: 'INVALID_LLM_LIMITS' });
}

module.exports = TenantLlmLimiter;
