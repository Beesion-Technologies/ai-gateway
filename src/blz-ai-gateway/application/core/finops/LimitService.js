// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Limit = require('./Limit.js');
const ForbiddenError = require('../../helper/ForbiddenError.js');
const log = require('../../helper/Log.js').get('LimitService');

const TASK_COUNTER_TTL_SECONDS = parseInt(process.env.BEE_AI_TASK_BUDGET_TTL_SECONDS || String(7 * 24 * 3600), 10);

function httpError(message, httpStatus, code) {
    return Object.assign(new Error(message), { httpStatus, code });
}

/**
 * LimitService — FinOps limits (budgets and quotas) and their counters.
 *
 * Definitions live in ILimitRepository (persistence.usecases.finopsLimit,
 * shared by every replica) and are kept in memory: applicable() runs on every
 * LLM call with no I/O; the definitions are reloaded at most every `refreshMs`,
 * triggered by use, never awaited, keeping the last ones if a reload fails.
 * Limits in config (`finops.limits`) are created on start when missing —
 * a limit edited through the API keeps its edits.
 *
 * Counters live in ICounterStore (persistence.usecases.finopsCounter), one key
 * per limit × scope value × calendar window, expiring with the window.
 */
module.exports = class LimitService {

    /**
     * @param {object} deps
     * @param {object} deps.repository     - ILimitRepository
     * @param {object} deps.counterStore   - ICounterStore
     * @param {string} [deps.counterPrefix='gw:finops:']
     * @param {string[]|null} [deps.adminRoles] - security.finopsAdminRoles (null = any authenticated caller)
     * @param {object[]} [deps.seed]       - finops.limits from config
     * @param {number} [deps.refreshMs=30000]
     */
    constructor({ repository, counterStore, counterPrefix = 'gw:finops:', adminRoles = null, seed = [], refreshMs = 30000, now = Date.now }) {
        this._repository = repository;
        this._counters = counterStore;
        this._prefix = counterPrefix;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._seed = seed ?? [];
        this._refreshMs = refreshMs;
        this._now = now;
        this._limits = [];
        this._loadedAt = 0;
        this._refreshing = null;
    }

    get counterStore() { return this._counters; }

    async init() {
        await this._repository.init?.();
        const seeded = this._seed.map(raw => Limit.normalize(raw)); // invalid config → build() fails
        for (const limit of seeded) {
            if (!(await this._repository.get(limit.id))) {
                await this._repository.save({ ...limit, updatedAt: new Date(this._now()).toISOString(), updatedBy: 'config' });
                log.info(`limit "${limit.id}" created from config`);
            }
        }
        await this._load();
        return this;
    }

    /** Whether any limit is defined (the admission stage is a no-op otherwise). */
    get active() {
        this._touch();
        return this._limits.some(l => l.enabled);
    }

    /**
     * Enabled limits that apply to a call: [{ limit, scopeValue }].
     * @param {{ tenantId, accountId, username, credentialId, agentName }} who
     * @param {string|null} model
     */
    applicable(who, model) {
        this._touch();
        const out = [];
        for (const limit of this._limits) {
            if (!limit.enabled || !Limit.matchesModel(limit, model) || !Limit.matchesAgent(limit, who?.agentName)) continue;
            const scopeValue = Limit.scopeValue(limit, who);
            if (scopeValue !== null) out.push({ limit, scopeValue });
        }
        return out;
    }

    /** Counter key of a limit for a scope value at a time. */
    counterKey(limit, scopeValue, at = this._now()) {
        const { id: windowId, endMs } = Limit.window(limit.window, at);
        const key = `${this._prefix}lim:${limit.id}:${encodeURIComponent(scopeValue)}:${windowId}`;
        // Counters outlive their window by an hour so a late reconcile still finds them; a task's
        // counter lives as long as a task reasonably can (TASK_COUNTER_TTL_SECONDS).
        const ttlSeconds = limit.scope.type === 'task' ? TASK_COUNTER_TTL_SECONDS
            : endMs === null ? null : Math.ceil((endMs - at) / 1000) + 3600;
        return { key, ttlSeconds, windowEndMs: endMs };
    }

    // ─── CRUD (API) ──────────────────────────────────────────────────────────

    async list() {
        await this._load();
        return [...this._limits].sort((a, b) => a.id.localeCompare(b.id));
    }

    async get(id) {
        const limit = await this._repository.get(id);
        if (!limit) throw httpError(`limit "${id}" not found`, 404, 'LIMIT_NOT_FOUND');
        return limit;
    }

    async save(id, raw, metadata = {}) {
        this._authorize(metadata);
        const limit = Limit.normalize({ ...raw, id });
        const record = { ...limit, updatedAt: new Date(this._now()).toISOString(), updatedBy: metadata?.origin?.username ?? null };
        await this._repository.save(record);
        this._limits = [...this._limits.filter(l => l.id !== id), record];
        log.info(`limit "${id}" saved by ${record.updatedBy ?? 'unknown'}`, { metric: limit.metric, window: limit.window, limit: limit.limit, action: limit.action });
        return record;
    }

    async delete(id, metadata = {}) {
        this._authorize(metadata);
        if (!(await this._repository.delete(id))) throw httpError(`limit "${id}" not found`, 404, 'LIMIT_NOT_FOUND');
        this._limits = this._limits.filter(l => l.id !== id);
        log.info(`limit "${id}" deleted by ${metadata?.origin?.username ?? 'unknown'}`);
        return { id, deleted: true };
    }

    /**
     * Consumption of a limit in its current window.
     * @param {string} id
     * @param {string} [scopeId] - required for a per-tenant/user/… limit without a fixed scope id
     */
    async status(id, scopeId) {
        const limit = await this.get(id);
        const scopeValue = limit.scope.type === 'global' ? '*' : (limit.scope.id ?? scopeId ?? null);
        if (!scopeValue) throw httpError(`limit "${id}" applies to each ${limit.scope.type}: pass scopeId`, 400, 'INVALID_LIMIT_QUERY');
        if (limit.scope.id && scopeId && scopeId !== limit.scope.id) throw httpError(`limit "${id}" is for ${limit.scope.type} "${limit.scope.id}"`, 400, 'INVALID_LIMIT_QUERY');
        const { key, windowEndMs } = this.counterKey(limit, scopeValue);
        const [current] = await this._counters.get([key]);
        return {
            limit,
            scopeValue,
            window: Limit.window(limit.window, this._now()).id,
            windowEndsAt: windowEndMs === null ? null : new Date(windowEndMs).toISOString(),
            current,
            remaining: Math.max(0, limit.limit - current),
            utilization: limit.limit > 0 ? current / limit.limit : null,
        };
    }

    // ─── Internals ───────────────────────────────────────────────────────────

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) throw new ForbiddenError('only security.finopsAdminRoles can change limits', 'LIMIT_FORBIDDEN');
    }

    async _load() {
        this._limits = await this._repository.list();
        this._loadedAt = this._now();
    }

    _touch() {
        if (this._refreshing || this._now() - this._loadedAt < this._refreshMs) return;
        this._refreshing = this._load()
            .catch(err => {
                this._loadedAt = this._now();
                log.error(`limit refresh failed, keeping what this replica knew: ${err.message}`);
            })
            .finally(() => { this._refreshing = null; });
    }
};
