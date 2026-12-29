// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ForbiddenError = require('../../helper/ForbiddenError.js');
const UsageSummary = require('./UsageSummary.js');
const Money = require('../finops/Money.js');
const log = require('../../helper/Log.js').get('UsageService');

/**
 * UsageService — records one UsageRecord per LLM call and serves the usage API.
 *
 * Writing never touches the request path: record() only pushes into an
 * in-memory buffer; a timer flushes it in batches (every `flushMs`, or as soon
 * as `batchSize` records are waiting). Before writing, each batch gets its
 * accountId/tenantId (username → Account, cached `identityTtlMs`). A batch
 * that fails is retried on the next flush up to `maxRetries` times, then
 * dropped; when the buffer exceeds `maxBuffered` the oldest records are
 * dropped. Both are logged and counted (`usage.write_errors`, `usage.dropped`).
 *
 * Reading (list/get): callers with a role in `adminRoles` see every record;
 * callers with a role in `tenantAdminRoles` see their own Tenant's (`tenantId` is forced to
 * theirs); anyone else only their own (`username` is forced to theirs). No identity → 403.
 */
// Costs are summed in nano-USD (Money: exact decimal), micro-USD and USD derived at the end.
const TOTAL_FIELDS = ['requests', 'costNanoUsd', 'unpricedRequests', 'inputTokens', 'outputTokens'];
const emptyTotals = () => Object.fromEntries(TOTAL_FIELDS.map(f => [f, 0]));
const addTotals = (totals, row) => {
    for (const f of TOTAL_FIELDS) totals[f] = f === 'costNanoUsd' ? Money.add(totals[f], row.costNanoUsd ?? Money.nanoOf(row)) : totals[f] + (Number(row[f]) || 0);
};
const finishTotals = (totals) => ({ ...totals, costMicroUsd: Money.microFromNano(totals.costNanoUsd), costUsd: Money.usdFromNano(totals.costNanoUsd) });
/** A stored record with `costNanoUsd` also on records written before nano-USD (costMicroUsd × 1000). */
const withNanoCost = (r) => (r && r.costNanoUsd === undefined ? { ...r, costNanoUsd: Money.nanoOf(r) } : r);
/** One unwritten record as a summary row (same rules as UsageSummary: unpriced = ok call without a cost). */
const recordTotals = (r) => ({
    requests: 1,
    costNanoUsd: Money.nanoOf(r) ?? 0,
    unpricedRequests: r.status === 'ok' && Money.nanoOf(r) === null ? 1 : 0,
    inputTokens: r.inputTokens ?? 0,
    outputTokens: r.outputTokens ?? 0,
});

module.exports = class UsageService {

    /**
     * @param {object} deps
     * @param {import('../../ports/persistence/IUsageRepository.js')} deps.repository
     * @param {object} [deps.accountService]    - Resolves username → { id, tenantId }.
     * @param {object} [deps.telemetry]
     * @param {string[]|null} [deps.adminRoles]
     * @param {boolean} [deps.captureContent=false]
     * @param {number} [deps.batchSize=500]
     * @param {number} [deps.flushMs=2000]
     * @param {number} [deps.maxBuffered=50000]
     * @param {number} [deps.maxRetries=3]
     * @param {number} [deps.identityTtlMs=60000]
     */
    constructor({ repository, accountService = null, telemetry = null, adminRoles = null, tenantAdminRoles = null, captureContent = false,
        batchSize = 500, flushMs = 2000, maxBuffered = 50000, maxRetries = 3, identityTtlMs = 60000 }) {
        if (!repository) throw new Error('[UsageService] repository is required');
        this._repository = repository;
        this._accountService = accountService;
        this._telemetry = telemetry;
        this._adminRoles = adminRoles?.length ? new Set(adminRoles) : null;
        this._tenantAdminRoles = tenantAdminRoles?.length ? new Set(tenantAdminRoles) : null;
        this.captureContent = captureContent === true;
        this._batchSize = batchSize;
        this._flushMs = flushMs;
        this._maxBuffered = maxBuffered;
        this._maxRetries = maxRetries;
        this._identityTtlMs = identityTtlMs;

        this._buffer = [];
        this._pending = null;     // { records, attempts } — a batch that failed, retried first
        this._flushing = null;
        this._inFlight = null;    // records of the batch being written (counted by accumulated())
        this._timer = null;
        this._identities = new Map(); // username → { accountId, tenantId, expires }
    }

    /** Starts the periodic flush. */
    start() {
        if (!this._timer && this._flushMs > 0) {
            this._timer = setInterval(() => { this.flush().catch(() => { }); }, this._flushMs);
            this._timer.unref?.();
        }
        return this;
    }

    /** Stops the timer and writes what is buffered. */
    async close() {
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        await this.flush();
    }

    /** Enqueues a record. Never throws, never awaits I/O. */
    record(record) {
        try {
            this._buffer.push(record);
            if (this._buffer.length > this._maxBuffered) {
                const dropped = this._buffer.splice(0, this._buffer.length - this._maxBuffered);
                this._metric('usage.dropped', dropped.length);
                log.warn(`usage buffer full: dropped ${dropped.length} oldest record(s)`);
            }
            if (this._buffer.length >= this._batchSize) this.flush().catch(() => { });
        } catch (err) {
            log.error(`could not enqueue a usage record: ${err.message}`, { err });
        }
    }

    /** @returns {number} Records waiting to be written. */
    get buffered() {
        return this._buffer.length + (this._pending?.records.length ?? 0);
    }

    /** Writes everything buffered (one batch at a time). Concurrent calls share the run. */
    flush() {
        this._flushing ??= this._flushAll().finally(() => { this._flushing = null; });
        return this._flushing;
    }

    async _flushAll() {
        while (this._pending || this._buffer.length) {
            const batch = this._pending ?? { records: this._buffer.splice(0, this._batchSize), attempts: 0 };
            this._pending = null;
            this._inFlight = batch.records;
            try {
                await this._enrich(batch.records);
                await this._repository.append(batch.records);
                this._inFlight = null;
            } catch (err) {
                this._inFlight = null;
                batch.attempts += 1;
                this._metric('usage.write_errors', 1);
                if (batch.attempts > this._maxRetries) {
                    this._metric('usage.dropped', batch.records.length);
                    log.error(`dropping ${batch.records.length} usage record(s) after ${batch.attempts} failed writes: ${err.message}`, { err });
                } else {
                    log.warn(`usage write failed (attempt ${batch.attempts}/${this._maxRetries + 1}), retrying on the next flush: ${err.message}`);
                    this._pending = batch;
                }
                return;
            }
        }
    }

    /** Fills accountId/tenantId (once per username per batch, cached). */
    async _enrich(records) {
        if (!this._accountService) return;
        const now = Date.now();
        for (const record of records) {
            if (!record.username || record.accountId) continue;
            let identity = this._identities.get(record.username);
            if (!identity || identity.expires < now) {
                let account = null;
                try { account = await this._accountService.getByUsername(record.username); } catch { account = null; }
                identity = { accountId: account?.id ?? null, tenantId: account?.tenantId ?? null, expires: now + this._identityTtlMs };
                this._identities.set(record.username, identity);
            }
            record.accountId = identity.accountId;
            record.tenantId = identity.tenantId;
        }
    }

    // ─── Read API ────────────────────────────────────────────────────────────

    /** withTotal=true adds `total` (records matching the filter, every page) — one more aggregate query. */
    async list(filter = {}, metadata = {}) {
        this._requireReadable();
        const { withTotal, ...rest } = filter;
        const scoped = await this._scope(rest, metadata);
        const queried = await this._repository.query(scoped);
        const page = { ...queried, records: (queried.records ?? []).map(withNanoCost) };
        if (withTotal !== true && withTotal !== 'true') return page;
        const { limit, cursor, ...forCount } = scoped;
        const summary = await this._repository.summarize(UsageSummary.normalize({ ...forCount, groupBy: '' }));
        return { ...page, total: summary.rows[0]?.requests ?? 0 };
    }

    async get(id, metadata = {}) {
        this._requireReadable();
        const record = await this._repository.get(id);
        if (!record) throw Object.assign(new Error(`usage record ${id} not found`), { httpStatus: 404, code: 'USAGE_RECORD_NOT_FOUND' });
        const tenantId = !this._isAdmin(metadata) && this._isTenantAdmin(metadata) ? await this._tenantOf(metadata?.origin?.username) : null;
        const visible = this._isAdmin(metadata) || record.username === metadata?.origin?.username || (tenantId && record.tenantId === tenantId);
        if (!visible) {
            // Same answer as a missing record: never reveal that someone else's exists.
            throw Object.assign(new Error(`usage record ${id} not found`), { httpStatus: 404, code: 'USAGE_RECORD_NOT_FOUND' });
        }
        return withNanoCost(record);
    }

    /**
     * Aggregated usage/cost (UsageSummary). Same visibility as list(): admins
     * see everything, anyone else only their own records.
     */
    async summary(rawFilter = {}, metadata = {}) {
        this._requireReadable();
        const filter = UsageSummary.normalize(await this._scope(rawFilter, metadata));
        return this._repository.summarize(filter);
    }

    /** The caller's own usage, whatever their roles (GET /me/usage). */
    async mySummary(rawFilter = {}, metadata = {}) {
        const username = metadata?.origin?.username;
        if (!username) throw new ForbiddenError('usage records require an authenticated caller', 'USAGE_FORBIDDEN');
        this._requireReadable();
        return this._repository.summarize(UsageSummary.normalize({ ...rawFilter, username }));
    }

    /**
     * Running totals of one user, and of one of their credentials (API keys): every call recorded
     * for them, the ones still waiting to be written included, so a call just made already counts.
     * For the gateway itself (the `gateway.accumulated` of a debug call), not an API: no visibility
     * rules, the caller asks for their own identity.
     * @param {{ username: string, credentialId?: string|null }} identity
     * @returns {Promise<{ username, credentialId, user: object, apiKey: object|null }|null>}
     *   Totals: { requests, costNanoUsd, costMicroUsd, costUsd, unpricedRequests, inputTokens, outputTokens };
     *   null without a username or when the records can't be queried.
     */
    async accumulated({ username, credentialId = null } = {}) {
        if (!username || this._repository.readable === false) return null;
        const { rows } = await this._repository.summarize(UsageSummary.normalize({ username, groupBy: 'credentialId' }));
        const user = emptyTotals();
        const apiKey = credentialId ? emptyTotals() : null;
        for (const row of rows) {
            addTotals(user, row);
            if (apiKey && row.credentialId === credentialId) addTotals(apiKey, row);
        }
        // Not written yet: the buffer, a batch waiting for a retry, the batch being written.
        const unwritten = [...(this._inFlight ?? []), ...(this._pending?.records ?? []), ...this._buffer];
        for (const record of unwritten) {
            if (record.username !== username) continue;
            const row = recordTotals(record);
            addTotals(user, row);
            if (apiKey && record.credentialId === credentialId) addTotals(apiKey, row);
        }
        return { username, credentialId, user: finishTotals(user), apiKey: apiKey && finishTotals(apiKey) };
    }

    /**
     * Sessions (conversations) with their usage and cost, most recent first: the `sessionId` of the
     * usage records (memory extension, `session` tag, legacy sessionId, realtime sessions). Same
     * visibility as list(). `q` = case-insensitive substring of the session id.
     * @returns {Promise<{ sessions: object[], total: number, limit: number, offset: number, truncated: boolean }>}
     */
    async sessions(rawFilter = {}, metadata = {}) {
        const { q, limit: rawLimit, offset: rawOffset, groupBy, ...rest } = rawFilter;
        const limit = rawLimit === undefined ? 50 : Number(rawLimit);
        const offset = rawOffset === undefined ? 0 : Number(rawOffset);
        if (!Number.isInteger(limit) || limit < 1) throw Object.assign(new Error('"limit" must be a positive integer'), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
        if (!Number.isInteger(offset) || offset < 0) throw Object.assign(new Error('"offset" must be a non-negative integer'), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
        const summary = await this.summary({ ...rest, groupBy: 'sessionId,parentSessionId' }, metadata);
        const needle = typeof q === 'string' && q ? q.toLowerCase() : null;
        const rows = summary.rows
            .filter(r => r.sessionId && (!needle || r.sessionId.toLowerCase().includes(needle)))
            .sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')))
            .map(r => ({ ...r, costUsd: Money.usdFromNano(r.costNanoUsd) }));
        return { sessions: rows.slice(offset, offset + Math.min(limit, 1000)), total: rows.length, limit: Math.min(limit, 1000), offset, truncated: summary.truncated };
    }

    /**
     * Cost of one session, broken down by LLM / model / route (text, audio, realtime turns…).
     * status: NO_USAGE (no record visible to the caller), UNPRICED (some call had no price — the
     * cost is a lower bound), PRICED. Every call is priced with the price in effect at its own time.
     */
    async sessionCost(sessionId, metadata = {}) {
        if (typeof sessionId !== 'string' || !sessionId) throw Object.assign(new Error('sessionId is required'), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
        const summary = await this.summary({ sessionId, groupBy: 'adapterId,model,route' }, metadata);
        const totals = { requests: 0, errors: 0, costNanoUsd: 0, unpricedRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, audioSeconds: 0, audioInputTokens: 0, audioOutputTokens: 0 };
        let firstAt = null;
        let lastAt = null;
        for (const r of summary.rows) {
            for (const k of Object.keys(totals)) totals[k] = k === 'costNanoUsd' ? Money.add(totals[k], r.costNanoUsd) : totals[k] + (Number(r[k]) || 0);
            if (r.firstAt && (!firstAt || r.firstAt < firstAt)) firstAt = r.firstAt;
            if (r.lastAt && (!lastAt || r.lastAt > lastAt)) lastAt = r.lastAt;
        }
        const status = !summary.rows.length ? 'NO_USAGE' : totals.unpricedRequests > 0 ? 'UNPRICED' : 'PRICED';
        return {
            sessionId, status,
            costNanoUsd: totals.costNanoUsd, costMicroUsd: Money.microFromNano(totals.costNanoUsd), costUsd: Money.usdFromNano(totals.costNanoUsd),
            firstAt, lastAt, totals: { ...totals, costMicroUsd: Money.microFromNano(totals.costNanoUsd) },
            breakdown: summary.rows.map(r => ({ ...r, costUsd: Money.usdFromNano(r.costNanoUsd) })),
        };
    }

    /** summary() as CSV (format=csv) or JSON. */
    async export(rawFilter = {}, metadata = {}) {
        const { format = 'csv', ...filter } = rawFilter;
        if (!['csv', 'json'].includes(format)) throw Object.assign(new Error('"format" must be csv or json'), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
        const summary = await this.summary(filter, metadata);
        return format === 'csv' ? { contentType: 'text/csv; charset=utf-8', body: UsageSummary.toCsv(summary) } : { contentType: 'application/json', body: summary };
    }

    async _scope(filter, metadata) {
        if (this._isAdmin(metadata)) return filter;
        const username = metadata?.origin?.username;
        if (!username) throw new ForbiddenError('usage records require an authenticated caller', 'USAGE_FORBIDDEN');
        if (this._isTenantAdmin(metadata)) {
            const tenantId = await this._tenantOf(username);
            // A tenant admin without a Tenant only sees their own records.
            return tenantId ? { ...filter, tenantId } : { ...filter, username };
        }
        return { ...filter, username };
    }

    _isTenantAdmin(metadata) {
        if (!this._tenantAdminRoles) return false;
        return (metadata?.origin?.roles ?? []).some(role => this._tenantAdminRoles.has(role));
    }

    /** The caller's Tenant (same cache as the records' enrichment). */
    async _tenantOf(username) {
        if (!username || !this._accountService) return null;
        const now = Date.now();
        let identity = this._identities.get(username);
        if (!identity || identity.expires < now) {
            let account = null;
            try { account = await this._accountService.getByUsername(username); } catch { account = null; }
            identity = { accountId: account?.id ?? null, tenantId: account?.tenantId ?? null, expires: now + this._identityTtlMs };
            this._identities.set(username, identity);
        }
        return identity.tenantId;
    }

    _isAdmin(metadata) {
        if (!this._adminRoles) return false;
        return (metadata?.origin?.roles ?? []).some(role => this._adminRoles.has(role));
    }

    _requireReadable() {
        if (this._repository.readable === false) {
            throw Object.assign(new Error('usage records are published to a message topic and cannot be queried from the gateway'), { httpStatus: 501, code: 'USAGE_NOT_QUERYABLE' });
        }
    }

    _metric(name, value) {
        try { this._telemetry?.recordMetric(name, value, {}); } catch { /* never throws */ }
    }
};
