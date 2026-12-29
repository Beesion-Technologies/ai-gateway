// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const Money = require('../finops/Money.js');
const log = require('../../helper/Log.js').get('ProviderCostReconciler');

const ROUTE = 'provider.cost_adjustment';

/**
 * ProviderCostReconciler — for providers that report the real cost of a session afterwards
 * (ElevenLabs conversations), turns the gateway's estimate into what was charged: once a session
 * is over and its cost is REPORTED, it appends one usage record
 *
 *   { route: provider.cost_adjustment, providerSessionId, sessionId, adapterId, model, username,
 *     costNanoUsd / costMicroUsd: reported − estimated (may be negative), priceVersion: provider_reported }
 *
 * so every sum (/usage/summary, /usage/sessions/{id}, exports) adds up to the provider's amount
 * without rewriting any record (usage stores are append-only). Budgets and quotas (FinOps
 * counters) keep the estimate that admitted the turns.
 *
 *   providerCostReconciliation:
 *     enabled: true
 *     everySeconds: 300        # how often it looks
 *     delaySeconds: 120        # a session's last turn must be at least this old (ElevenLabs settles after the call)
 *     lookbackHours: 48        # sessions older than this are no longer looked at (PENDING forever → given up)
 *     adapters: [ElevenLabs]
 *
 * Run it on ONE replica (or accept a duplicate adjustment if two look at the same session at the
 * same time): adjustments are found by `providerSessionId`, so a session is adjusted once otherwise.
 */
module.exports = class ProviderCostReconciler {

    static normalize(raw = {}) {
        const cfg = raw ?? {};
        const num = (v, d, name, min = 1) => {
            const n = v ?? d;
            if (!Number.isFinite(n) || n < min) throw new Error(`[providerCostReconciliation] ${name} must be a number >= ${min}`);
            return n;
        };
        const adapters = cfg.adapters ?? ['ElevenLabs'];
        if (!Array.isArray(adapters) || adapters.some(a => typeof a !== 'string' || !a)) throw new Error('[providerCostReconciliation] adapters must be a list of LLM ids');
        return {
            enabled: cfg.enabled === true,
            everySeconds: num(cfg.everySeconds, 300, 'everySeconds', 10),
            delaySeconds: num(cfg.delaySeconds, 120, 'delaySeconds', 0),
            lookbackHours: num(cfg.lookbackHours, 48, 'lookbackHours', 1),
            adapters,
        };
    }

    /**
     * @param {object} deps
     * @param {object} deps.repository  - IUsageRepository (readable)
     * @param {object} deps.usage       - UsageService (record())
     * @param {object} deps.pipeline    - LlmCallPipeline (providerSessionCost())
     */
    constructor({ repository, usage, pipeline, config = {}, telemetry = null, now = Date.now }) {
        this._repository = repository;
        this._usage = usage;
        this._pipeline = pipeline;
        this._cfg = ProviderCostReconciler.normalize(config);
        this._telemetry = telemetry;
        this._now = now;
        this._timer = null;
        this._running = null;
    }

    start() {
        if (!this._cfg.enabled || this._timer) return this;
        this._timer = setInterval(() => { this.run().catch(err => log.error(`reconciliation failed: ${err.message}`)); }, this._cfg.everySeconds * 1000);
        this._timer.unref?.();
        return this;
    }

    stop() {
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        return this._running ?? Promise.resolve();
    }

    /** One pass. @returns {Promise<{ reported: number, pending: number, failed: number }>} */
    run() {
        this._running ??= this._run().finally(() => { this._running = null; });
        return this._running;
    }

    async _run() {
        const out = { reported: 0, pending: 0, failed: 0 };
        const now = this._now();
        const from = new Date(now - this._cfg.lookbackHours * 3600 * 1000).toISOString();
        const settledBefore = new Date(now - this._cfg.delaySeconds * 1000).toISOString();
        for (const adapterId of this._cfg.adapters) {
            for (const session of (await this._sessions(adapterId, from)).values()) {
                if (session.lastAt > settledBefore) continue; // maybe still running
                if (await this._adjusted(session.providerSessionId)) continue;
                let reported;
                try {
                    reported = await this._pipeline.providerSessionCost({ adapterId, username: session.username, providerSessionId: session.providerSessionId });
                } catch (err) {
                    out.failed++;
                    log.warn(`cost of ${adapterId} session ${session.providerSessionId} could not be read: ${err.message}`);
                    continue;
                }
                if (reported?.status !== 'REPORTED' || !Number.isFinite(reported.costUsd)) { out.pending++; continue; }
                this._usage.record(this._adjustment(adapterId, session, reported));
                out.reported++;
            }
        }
        if (out.reported) await this._usage.flush?.();
        try { this._telemetry?.recordMetric('usage.provider_cost_adjustments', out.reported, {}); } catch { /* never breaks */ }
        return out;
    }

    /** Turns of the window with a provider session, grouped by it. @private */
    async _sessions(adapterId, from) {
        const sessions = new Map();
        let cursor = null;
        do {
            const page = await this._repository.query({ adapterId, route: 'realtime.turn', from, limit: 1000, ...(cursor ? { cursor } : {}) });
            for (const r of page.records) {
                if (!r.providerSessionId) continue;
                const s = sessions.get(r.providerSessionId) ?? {
                    providerSessionId: r.providerSessionId, sessionId: r.sessionId ?? null, username: r.username, tenantId: r.tenantId ?? null,
                    accountId: r.accountId ?? null, model: r.model ?? null, estimatedNanoUsd: 0, lastAt: r.timestamp,
                };
                s.estimatedNanoUsd = Money.add(s.estimatedNanoUsd, Money.nanoOf(r));
                if (r.timestamp > s.lastAt) s.lastAt = r.timestamp;
                sessions.set(r.providerSessionId, s);
            }
            cursor = page.nextCursor;
        } while (cursor);
        return sessions;
    }

    async _adjusted(providerSessionId) {
        const page = await this._repository.query({ route: ROUTE, providerSessionId, limit: 1 });
        return page.records.length > 0;
    }

    _adjustment(adapterId, session, reported) {
        const reportedNanoUsd = Money.nanoFromUsd(reported.costUsd);
        const costNanoUsd = Money.sub(reportedNanoUsd, session.estimatedNanoUsd);
        return {
            id: crypto.randomUUID(),
            timestamp: new Date(this._now()).toISOString(),
            durationMs: 0, ttftMs: null,
            route: ROUTE, entrypoint: null, transport: null, stream: false,
            username: session.username, credentialId: null, accountId: session.accountId, tenantId: session.tenantId,
            sessionId: session.sessionId, parentSessionId: null, providerSessionId: session.providerSessionId,
            adapterId, model: session.model, requestedModel: session.model,
            inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
            costNanoUsd,
            costMicroUsd: Money.microFromNano(costNanoUsd),
            priceVersion: 'provider_reported',
            status: 'ok', stopReason: null, errorCode: null, httpStatus: 200, attempts: 1, internal: false,
            content: null,
            providerCost: {
                reportedNanoUsd, estimatedNanoUsd: session.estimatedNanoUsd,
                reportedMicroUsd: Money.microFromNano(reportedNanoUsd), estimatedMicroUsd: Money.microFromNano(session.estimatedNanoUsd),
                breakdown: reported.breakdown ?? null,
            },
        };
    }
};

module.exports.ROUTE = ROUTE;
