// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const TokenEstimate = require('../../helper/TokenEstimate.js');
const Money = require('./Money.js');
const log = require('../../helper/Log.js').get('AdmissionStage');


/**
 * AdmissionStage — LlmCallPipeline stage that enforces FinOps limits.
 *
 * before (runs before Secure Data and before any API key is decrypted):
 *   1. who is calling: username, credentialId, agentName + account/tenant (CallerDirectory);
 *   2. `downgrade` limits that the call would exceed switch it to `downgradeTo`;
 *   3. reserve an ESTIMATE on every applicable counter — requests: 1;
 *      tokens: prompt chars / 4 + max output tokens; cost: that × the model's price —
 *      atomically against `reject` limits (over → 402 BUDGET_EXCEEDED / 429 QUOTA_EXCEEDED
 *      with Retry-After = end of the window); `alert`/`downgrade` limits are only counted.
 * after: replace the estimate with the real usage and cost (CostStage runs first) and
 *   fire the soft/hard threshold alerts once per window.
 * onError: give the estimate back.
 *
 * A call can overshoot a limit by at most the gap between its estimate and its real
 * usage — accepted by design (documented in the plan). If the counter store fails:
 * `failMode: open` lets the call through (logged + metric), `closed` answers 503.
 */
module.exports = class AdmissionStage {

    /**
     * @param {object} deps
     * @param {import('./LimitService.js')|null} deps.limitService - null: only identify the caller
     * @param {import('../../helper/CallerDirectory.js')} deps.callerDirectory
     * @param {import('./PriceCatalog.js')} [deps.priceCatalog]
     * @param {object} [deps.llmProvider] - resolves downgradeTo models
     * @param {object} [deps.telemetry]
     * @param {object} [deps.eventBus]   - GatewayEventBus (events.enabled)
     * @param {'open'|'closed'} [deps.failMode='open']
     */
    constructor({ limitService, callerDirectory, priceCatalog = null, llmProvider = null, telemetry = null, eventBus = null, failMode = 'open' }) {
        this._limits = limitService;
        this._directory = callerDirectory;
        this._prices = priceCatalog;
        this._llmProvider = llmProvider;
        this._telemetry = telemetry;
        this._eventBus = eventBus;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
        this.name = 'admission';
        this._utilization = new Map(); // `${limitId}|${scopeValue}` → { value, attrs, windowEndMs }
        this._now = Date.now;
    }

    /**
     * Last known utilization (consumption / limit) of each limit in its current window, for the
     * `gateway.finops.utilization` observable gauge. Only scopes global, tenant and agent (label
     * cardinality); values are the shared counter as read by this replica's latest call.
     * Windows that ended are dropped. @returns {{ value: number, attrs: object }[]}
     */
    utilizations() {
        const now = this._now();
        const out = [];
        for (const [k, u] of this._utilization) {
            if (u.windowEndMs && u.windowEndMs <= now) { this._utilization.delete(k); continue; }
            out.push({ value: u.value, attrs: u.attrs });
        }
        return out;
    }

    /** @private */
    _observe(entry, current) {
        const { limit, scopeValue, windowEndMs } = entry;
        const type = limit.scope.type;
        if (!['global', 'tenant', 'agent'].includes(type) || !(limit.limit > 0) || !Number.isFinite(current)) return;
        const attrs = { limit_id: limit.id, scope_type: type, metric: limit.metric, window: limit.window,
            ...(type === 'tenant' ? { tenant: scopeValue } : {}), ...(type === 'agent' ? { agent: scopeValue } : {}) };
        const key = `${limit.id}|${scopeValue ?? ''}`;
        if (!this._utilization.has(key) && this._utilization.size >= 10000) return;
        this._utilization.set(key, { value: Number((current / limit.limit).toFixed(4)), attrs, windowEndMs: Number.isFinite(windowEndMs) ? windowEndMs : null });
    }

    async before(ctx) {
        const who = await this._directory.identify(ctx);
        // Without limits the stage only identifies the caller (tenant/account for the usage
        // record and the `tenant` label of the cost metric).
        if (!this._limits?.active) return;

        try {
            await this._downgradeIfNeeded(ctx, who);
            const applicable = this._limits.applicable(who, ctx.model);
            if (!applicable.length) return;

            const estimate = this._estimate(ctx);
            const now = ctx.startedAt;
            const entries = applicable.map(({ limit, scopeValue }) => {
                const { key, ttlSeconds, windowEndMs } = this._limits.counterKey(limit, scopeValue, now);
                return { limit, scopeValue, key, ttlSeconds, windowEndMs, amount: estimate[limit.metric] };
            });
            const result = await this._limits.counterStore.reserve(entries.map(e => ({
                key: e.key, amount: e.amount, ttlSeconds: e.ttlSeconds, limit: e.limit.action === 'reject' ? e.limit.limit : null,
            })));
            if (!result.ok) {
                this._observe(entries[result.index], result.current);
                throw this._rejection(ctx, entries[result.index], result.current);
            }
            ctx.finops = { entries, estimate };
        } catch (err) {
            if (err instanceof GatewayError) throw err;
            this._storeFailure(err);
        }
    }

    async after(ctx) {
        const reserved = ctx.finops?.entries;
        if (!reserved?.length) return;
        const usage = ctx.response?.usage ?? {};
        const actual = {
            requests: 1,
            tokens: TokenEstimate.actual(usage),
            // Budgets count whole micro-USD (Limit.js): the call's exact nano-USD, rounded half up.
            cost: Money.isNano(ctx.costNanoUsd) ? Money.microRoundedFromNano(ctx.costNanoUsd) : 0,
        };
        await Promise.all(reserved.map(async (entry) => {
            try {
                const delta = actual[entry.limit.metric] - entry.amount;
                const value = delta === 0
                    ? (await this._limits.counterStore.get([entry.key]))[0]
                    : await this._limits.counterStore.incrBy(entry.key, delta, entry.ttlSeconds);
                this._observe(entry, value);
                await this._thresholds(ctx, entry, value);
            } catch (err) {
                this._storeFailure(err, { reconcile: true });
            }
        }));
    }

    async onError(ctx) {
        const reserved = ctx.finops?.entries;
        if (!reserved?.length) return;
        ctx.finops = null;
        await Promise.all(reserved.map(e => this._limits.counterStore.incrBy(e.key, -e.amount, e.ttlSeconds).catch(() => { })));
    }

    // ─── Internals ───────────────────────────────────────────────────────────

    _estimate(ctx) {
        const { inputTokens, outputTokens } = TokenEstimate.of(ctx.request ?? {});
        const price = this._prices?.priceFor(ctx.adapterId, ctx.model, ctx.startedAt)?.price ?? null;
        // tokens × USD per 1M tokens = micro-USD, in decimal (Money), rounded to a whole micro-USD.
        const cost = price ? Money.round(Money.dec(inputTokens).times(Money.dec(price.input) ?? 0).plus(Money.dec(outputTokens).times(Money.dec(price.output) ?? 0))) : 0;
        return { requests: 1, tokens: inputTokens + outputTokens, cost };
    }

    async _downgradeIfNeeded(ctx, who) {
        const candidates = this._limits.applicable(who, ctx.model).filter(a => a.limit.action === 'downgrade');
        if (!candidates.length) return;
        const estimate = this._estimate(ctx);
        for (const { limit, scopeValue } of candidates) {
            const { key } = this._limits.counterKey(limit, scopeValue, ctx.startedAt);
            const [current] = await this._limits.counterStore.get([key]);
            if (current + estimate[limit.metric] <= limit.limit) continue;
            const target = this._llmProvider?.resolveModel?.(limit.downgradeTo) ?? null;
            if (!target) {
                log.warn(`limit "${limit.id}": downgradeTo "${limit.downgradeTo}" is not a known model — not downgraded`);
                continue;
            }
            const from = ctx.model;
            ctx.request = { ...ctx.request, llm: { ...ctx.request.llm, id: target.adapterId, model: target.providerModel } };
            ctx.adapterId = target.adapterId;
            ctx.model = target.providerModel;
            ctx.downgradedFrom = from;
            this._metric('finops.downgraded', { scope_type: limit.scope.type, metric: limit.metric, window: limit.window, from, to: target.providerModel });
            this._emit('gateway.finops.downgraded', { limitId: limit.id, scopeValue, from, to: target.providerModel, correlationId: ctx.correlationId });
            log.info(`limit "${limit.id}" downgraded ${from} → ${target.providerModel}`, { scopeValue });
            return; // one downgrade per call
        }
    }

    _rejection(ctx, entry, current) {
        const { limit, scopeValue, windowEndMs } = entry;
        const isTask = limit.scope.type === 'task';
        const isBudget = limit.metric === 'cost';
        this._metric('finops.rejected', { scope_type: limit.scope.type, metric: limit.metric, window: limit.window });
        if (isTask) {
            this._emit('gateway.finops.exceeded', { limitId: limit.id, scopeValue, metric: limit.metric, window: limit.window, limit: limit.limit, current, correlationId: ctx.correlationId });
            return new GatewayError(402, 'TASK_BUDGET_EXCEEDED',
                `task budget "${limit.id}" exceeded: ${limit.metric} of task ${scopeValue} (${current}/${limit.limit})`,
                { details: { limitId: limit.id, metric: limit.metric, limit: limit.limit, current, rootTaskId: scopeValue } });
        }
        this._emit('gateway.finops.exceeded', { limitId: limit.id, scopeValue, metric: limit.metric, window: limit.window, limit: limit.limit, current, correlationId: ctx.correlationId });
        const headers = windowEndMs === null ? {} : { 'Retry-After': GatewayError.retryAfterSeconds(windowEndMs - Date.now()) };
        return new GatewayError(isBudget ? 402 : 429, isBudget ? 'BUDGET_EXCEEDED' : 'QUOTA_EXCEEDED',
            `${isBudget ? 'budget' : 'quota'} "${limit.id}" exceeded: ${limit.metric} per ${limit.window} for ${limit.scope.type}${limit.scope.type === 'global' ? '' : ` "${scopeValue}"`}`,
            { headers, details: { limitId: limit.id, metric: limit.metric, window: limit.window, limit: limit.limit, current } });
    }

    async _thresholds(ctx, entry, value) {
        const { limit, scopeValue, key, ttlSeconds } = entry;
        const levels = [];
        if (limit.softLimitPct && value >= Math.ceil(limit.limit * limit.softLimitPct / 100)) levels.push('soft');
        if (limit.limit > 0 && value >= limit.limit) levels.push('hard');
        for (const level of levels) {
            if (!(await this._limits.counterStore.setOnce(`${key}:${level}`, ttlSeconds))) continue;
            this._metric('finops.threshold', { scope_type: limit.scope.type, metric: limit.metric, window: limit.window, result: level });
            this._emit('gateway.finops.threshold', { limitId: limit.id, scopeValue, level, metric: limit.metric, window: limit.window, limit: limit.limit, current: value, correlationId: ctx.correlationId });
            log.warn(`limit "${limit.id}" for ${limit.scope.type} "${scopeValue}" crossed its ${level} threshold (${value}/${limit.limit} ${limit.metric} per ${limit.window})`);
        }
    }

    _storeFailure(err, { reconcile = false } = {}) {
        this._metric('finops.store_errors', {});
        if (this._failMode === 'closed' && !reconcile) {
            throw new GatewayError(503, 'LIMITS_UNAVAILABLE', 'limits are temporarily unavailable', { cause: err });
        }
        log.error(`counter store ${reconcile ? 'reconcile' : 'check'} failed (failMode ${this._failMode}${reconcile ? '' : ': call allowed'}): ${err.message}`);
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks the call */ }
    }

    _emit(event, context) {
        try { this._eventBus?.emit(event, context); } catch { /* never breaks the call */ }
    }
};
