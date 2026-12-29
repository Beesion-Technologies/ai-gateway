// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const LikeMatcher = require('../../helper/LikeMatcher.js');

/**
 * Limit — a budget (cost) or a quota (tokens / requests) over a time window.
 *
 *   id:           tenant-acme-monthly
 *   scope:        { type: tenant, id: acme }   # global | tenant | account | user | credential | agent | task
 *                                              # without id: applies to EACH tenant/user/… separately
 *   metric:       cost                         # cost (micro-USD) | tokens | requests
 *   window:       month                        # minute | hour | day | month (calendar, UTC) | total
 *   limit:        500000000                    # 500 USD in micro-USD
 *   softLimitPct: 80                           # optional — alert when crossed
 *   action:       reject                       # reject | downgrade | alert
 *   downgradeTo:  claude-haiku-4-5             # with action: downgrade
 *   models:       ['claude-opus%']             # optional — only calls to these models (LIKE patterns)
 *   agents:       ['debtorAgent']              # optional — only calls made by these agents (LIKE patterns)
 *
 * scope `task` (window must be `total`, no id): a cap per agent task, counted on the ROOT
 * task, so delegated sub-tasks add up to the same budget. Exceeding it answers
 * 402 TASK_BUDGET_EXCEEDED whatever the metric, and the task (and its parent) stop.
 *   enabled:      true
 *
 *
 */
const SCOPES = ['global', 'tenant', 'account', 'user', 'credential', 'agent', 'task'];
const METRICS = ['cost', 'tokens', 'requests'];
const WINDOWS = ['minute', 'hour', 'day', 'month', 'total'];
const ACTIONS = ['reject', 'downgrade', 'alert'];
const ID = /^[A-Za-z0-9._:-]{1,100}$/;

function invalid(message) {
    return Object.assign(new Error(`invalid limit: ${message}`), { httpStatus: 400, code: 'INVALID_LIMIT' });
}

function oneOf(value, list, name) {
    if (!list.includes(value)) throw invalid(`"${name}" must be one of ${list.join(', ')}`);
    return value;
}

module.exports = {
    SCOPES, METRICS, WINDOWS, ACTIONS,

    /** Validates and normalizes a limit definition. Throws 400 INVALID_LIMIT. */
    normalize(raw) {
        if (!raw || typeof raw !== 'object') throw invalid('must be an object');
        if (typeof raw.id !== 'string' || !ID.test(raw.id)) throw invalid('"id" must match [A-Za-z0-9._:-]{1,100}');
        const scopeType = oneOf(raw.scope?.type, SCOPES, 'scope.type');
        const scopeId = raw.scope?.id ?? null;
        if (scopeType === 'global' && scopeId !== null) throw invalid('a global scope has no id');
        if (scopeId !== null && (typeof scopeId !== 'string' || !scopeId)) throw invalid('"scope.id" must be a non-empty string');
        const metric = oneOf(raw.metric, METRICS, 'metric');
        const window = oneOf(raw.window, WINDOWS, 'window');
        if (scopeType === 'task') {
            if (scopeId !== null) throw invalid('a task scope has no id (it applies to every task — filter with "agents")');
            if (window !== 'total') throw invalid('a task scope needs window "total"');
        }
        const limit = Number(raw.limit);
        if (!Number.isInteger(limit) || limit < 0) throw invalid('"limit" must be an integer >= 0 (cost in micro-USD)');
        const action = oneOf(raw.action ?? 'reject', ACTIONS, 'action');
        if (action === 'downgrade' && (typeof raw.downgradeTo !== 'string' || !raw.downgradeTo)) throw invalid('"downgradeTo" is required with action downgrade');
        let softLimitPct = null;
        if (raw.softLimitPct !== undefined && raw.softLimitPct !== null) {
            softLimitPct = Number(raw.softLimitPct);
            if (!Number.isFinite(softLimitPct) || softLimitPct <= 0 || softLimitPct >= 100) throw invalid('"softLimitPct" must be between 0 and 100 (exclusive)');
        }
        const patterns = (field) => {
            const value = raw[field];
            if (value === undefined || value === null) return null;
            if (!Array.isArray(value) || !value.length || value.some(m => typeof m !== 'string' || !m)) throw invalid(`"${field}" must be a non-empty list of names / LIKE patterns`);
            return [...value];
        };
        const models = patterns('models');
        const agents = patterns('agents');
        return {
            id: raw.id,
            scope: { type: scopeType, id: scopeId },
            metric,
            window,
            limit,
            softLimitPct,
            action,
            downgradeTo: action === 'downgrade' ? raw.downgradeTo : null,
            models,
            agents,
            enabled: raw.enabled !== false,
            description: typeof raw.description === 'string' ? raw.description : null,
        };
    },

    /** Whether a limit applies to a call to `model`. */
    matchesModel(limit, model) {
        if (!limit.models) return true;
        if (!model) return false;
        return limit.models.some(pattern => LikeMatcher.toPredicate(pattern)(model));
    },

    /** Whether a limit applies to a call made by `agentName` (no `agents` = any caller). */
    matchesAgent(limit, agentName) {
        if (!limit.agents) return true;
        if (!agentName) return false;
        return limit.agents.some(pattern => LikeMatcher.toPredicate(pattern)(agentName));
    },

    /**
     * The value of the call's identity the limit's scope counts by, or null when it
     * doesn't apply (scope with an id for someone else, or identity unknown).
     * @param {object} limit
     * @param {{ tenantId?, accountId?, username?, credentialId?, agentName? }} who
     */
    scopeValue(limit, who) {
        const field = { global: null, tenant: 'tenantId', account: 'accountId', user: 'username', credential: 'credentialId', agent: 'agentName', task: 'rootTaskId' }[limit.scope.type];
        if (!field) return '*';
        const value = who?.[field] ?? null;
        if (value === null) return null;
        if (limit.scope.id !== null && limit.scope.id !== value) return null;
        return value;
    },

    /** Calendar window containing `at` (UTC): { id, endMs } — endMs null for total. */
    window(window, at = Date.now()) {
        const d = new Date(at);
        const y = d.getUTCFullYear();
        const mo = d.getUTCMonth();
        const day = d.getUTCDate();
        const h = d.getUTCHours();
        const mi = d.getUTCMinutes();
        const pad = (n) => String(n).padStart(2, '0');
        switch (window) {
            case 'minute': return { id: `${y}${pad(mo + 1)}${pad(day)}T${pad(h)}${pad(mi)}`, endMs: Date.UTC(y, mo, day, h, mi + 1) };
            case 'hour': return { id: `${y}${pad(mo + 1)}${pad(day)}T${pad(h)}`, endMs: Date.UTC(y, mo, day, h + 1) };
            case 'day': return { id: `${y}${pad(mo + 1)}${pad(day)}`, endMs: Date.UTC(y, mo, day + 1) };
            case 'month': return { id: `${y}${pad(mo + 1)}`, endMs: Date.UTC(y, mo + 1, 1) };
            default: return { id: 'total', endMs: null };
        }
    },
};
