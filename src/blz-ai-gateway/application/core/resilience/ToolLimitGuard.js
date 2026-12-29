// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const GatewayError = require('../../helper/GatewayError.js');
const Limit = require('../finops/Limit.js');
const log = require('../../helper/Log.js').get('ToolLimitGuard');

/**
 * ToolLimitGuard — rate limits and quotas on MCP tool calls.
 *
 *   toolLimits:
 *     failMode: open                       # open (default): store down → call allowed | closed → 503
 *     rules:
 *       - { tools: ['crm__*'], scope: user, rpm: 30 }                    # rate: token bucket, per minute
 *       - { tools: ['sms__send'], scope: tenant, limit: 1000, window: day } # quota: calendar window (UTC)
 *       - { connections: [billing], scope: global, rpm: 600 }
 *       - { tools: ['crm__*'], scope: user, id: batch-bot, rpm: 300 }     # overrides the generic rule for one user
 *       - { tools: ['*'], scope: user, rpm: 120, perTool: true }          # one bucket per tool instead of shared
 *
 * A rule applies to a tool when the tool's name matches one of `tools` (`*`
 * wildcard; none = every tool) AND its MCP connection is one of `connections`
 * (none = any). Scopes: global | tenant | account | user | credential, resolved
 * from the caller's identity (CallerDirectory). Like RateLimitRule, a rule with
 * an `id` overrides the generic rule (same tools/connections/kind, no id) for that
 * consumer. A rule's bucket/counter is shared by every tool it matches, unless
 * `perTool: true`.
 *
 * Checked by McpGateway.callTool — both direct calls (POST /mcp/tools/{name}/call,
 * RPC mcp.callTool) and agent tool calls (a2aCallTool) — after the tool is
 * resolved, before the MCP server is contacted. Over a limit → 429
 * TOOL_RATE_LIMITED / TOOL_QUOTA_EXCEEDED with Retry-After; an agent receives it
 * as a tool error and its LLM decides what to do. Every attempt counts, also one
 * that fails afterwards (like LLM requests).
 */
const SCOPES = ['global', 'tenant', 'account', 'user', 'credential'];
const FIELD = { tenant: 'tenantId', account: 'accountId', user: 'username', credential: 'credentialId' };
const WINDOWS = ['minute', 'hour', 'day', 'month'];

function invalid(message) {
    return new Error(`[toolLimits] invalid rule: ${message}`);
}

function patterns(raw, field, where) {
    if (raw === undefined || raw === null) return null;
    const list = [].concat(raw);
    if (!list.length || list.some(p => typeof p !== 'string' || !p)) throw invalid(`${where} ${field} must be a non-empty list of names`);
    return list;
}

function matcher(list) {
    if (!list) return () => true;
    const regexes = list.map(p => new RegExp(`^${p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
    return (value) => typeof value === 'string' && regexes.some(r => r.test(value));
}

module.exports = class ToolLimitGuard {

    /** Validates the `toolLimits.rules` config list. Throws at build time. */
    static normalize(rules = []) {
        if (!Array.isArray(rules)) throw invalid('toolLimits.rules must be a list');
        return rules.map((raw, i) => {
            const where = `#${i + 1}`;
            if (!SCOPES.includes(raw?.scope)) throw invalid(`${where} scope must be one of ${SCOPES.join(', ')}`);
            if (raw.scope === 'global' && raw.id !== undefined) throw invalid(`${where} a global rule has no id`);
            const tools = patterns(raw.tools, 'tools', where);
            const connections = patterns(raw.connections, 'connections', where);
            const isRate = raw.rpm !== undefined;
            const isQuota = raw.limit !== undefined || raw.window !== undefined;
            if (isRate === isQuota) throw invalid(`${where} needs either rpm, or limit + window`);
            if (isRate && (!Number.isInteger(raw.rpm) || raw.rpm <= 0)) throw invalid(`${where} rpm must be a positive integer`);
            if (isQuota) {
                if (!Number.isInteger(raw.limit) || raw.limit <= 0) throw invalid(`${where} limit must be a positive integer`);
                if (!WINDOWS.includes(raw.window)) throw invalid(`${where} window must be one of ${WINDOWS.join(', ')}`);
            }
            const rule = {
                tools, connections,
                scope: raw.scope,
                id: raw.id === undefined || raw.id === null ? null : String(raw.id),
                kind: isRate ? 'rate' : 'quota',
                rpm: isRate ? raw.rpm : null,
                limit: isQuota ? raw.limit : null,
                window: isQuota ? raw.window : null,
                perTool: raw.perTool === true,
            };
            // What the rule limits, without the id: an id rule overrides the generic one with the same selector.
            rule.selector = JSON.stringify([rule.tools, rule.connections, rule.kind, rule.window, rule.perTool]);
            // Stable bucket/counter name across restarts and rule reorderings.
            rule.key = crypto.createHash('sha256').update(JSON.stringify([rule.selector, rule.scope, rule.id, rule.rpm, rule.limit])).digest('hex').slice(0, 12);
            rule.matchesTool = matcher(rule.tools);
            rule.matchesConnection = matcher(rule.connections);
            return rule;
        });
    }

    /**
     * @param {object} deps
     * @param {object[]} deps.rules          - normalize() output
     * @param {object} [deps.bucketStore]    - ITokenBucketStore (rate rules)
     * @param {object} [deps.counterStore]   - ICounterStore (quota rules)
     * @param {object} deps.callerDirectory  - CallerDirectory
     * @param {string} [deps.bucketPrefix='gw:ratelimit:']
     * @param {string} [deps.counterPrefix='gw:finops:']
     * @param {'open'|'closed'} [deps.failMode='open']
     */
    constructor({ rules, bucketStore = null, counterStore = null, callerDirectory, bucketPrefix = 'gw:ratelimit:', counterPrefix = 'gw:finops:', telemetry = null, failMode = 'open', now = Date.now }) {
        this._bucketStore = bucketStore;
        this._counterStore = counterStore;
        this._directory = callerDirectory;
        this._bucketPrefix = bucketPrefix;
        this._counterPrefix = counterPrefix;
        this._telemetry = telemetry;
        this._now = now;
        this.setRules(rules, failMode);
    }

    setRules(rules, failMode = this._failMode) {
        if (rules.some(r => r.kind === 'rate') && !this._bucketStore) throw new Error('[toolLimits] rate rules need a token bucket store');
        if (rules.some(r => r.kind === 'quota') && !this._counterStore) throw new Error('[toolLimits] quota rules need a counter store');
        this._rules = rules;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
    }

    get size() {
        return this._rules.length;
    }

    /**
     * Takes one call from every limit that applies, or throws 429.
     * @param {{ tool: string, connection: string|null }} target
     * @param {object} metadata - The call's metadata (origin.username, origin.credentialId).
     */
    async check({ tool, connection = null }, metadata = {}) {
        const matching = this._rules.filter(r => r.matchesTool(tool) && r.matchesConnection(connection));
        if (!matching.length) return;
        const who = await this._directory.identify({
            username: metadata?.origin?.username ?? null,
            metadata,
            agentName: null,
            rootTaskId: null,
        });
        const applicable = this._applicable(matching, who);
        if (!applicable.length) return;

        const at = this._now();
        const rates = [];
        const quotas = [];
        for (const { rule, scopeValue } of applicable) {
            const subject = `${rule.key}:${rule.scope}:${encodeURIComponent(scopeValue)}${rule.perTool ? `:${encodeURIComponent(tool)}` : ''}`;
            if (rule.kind === 'rate') {
                rates.push({ rule, scopeValue, key: `${this._bucketPrefix}tool:${subject}`, capacity: rule.rpm, refillPerSecond: rule.rpm / 60, cost: 1 });
            } else {
                const win = Limit.window(rule.window, at);
                quotas.push({ rule, scopeValue, endMs: win.endMs, key: `${this._counterPrefix}tool:${subject}:${win.id}`, amount: 1, limit: rule.limit, ttlSeconds: Math.ceil((win.endMs - at) / 1000) + 60 });
            }
        }

        let rateResult = { ok: true };
        let quotaResult = { ok: true };
        try {
            if (rates.length) rateResult = await this._bucketStore.take(rates.map(({ key, capacity, refillPerSecond, cost }) => ({ key, capacity, refillPerSecond, cost })));
            if (rateResult.ok && quotas.length) quotaResult = await this._counterStore.reserve(quotas.map(({ key, amount, limit, ttlSeconds }) => ({ key, amount, limit, ttlSeconds })));
        } catch (err) {
            this._metric('tool.limit_store_errors', {});
            if (this._failMode === 'closed') throw new GatewayError(503, 'TOOL_LIMITS_UNAVAILABLE', 'tool limits are temporarily unavailable', { cause: err });
            log.error(`tool limit store failed (failMode open: call allowed): ${err.message}`);
            return;
        }
        if (!rateResult.ok) throw this._rateRejection(tool, rates[rateResult.index], rateResult);
        if (!quotaResult.ok) throw this._quotaRejection(tool, quotas[quotaResult.index], at);
    }

    /** Per selector (tools/connections/kind) and scope: this caller's id rule if any, else the generic one. */
    _applicable(rules, who) {
        const out = [];
        const groups = new Map();
        for (const rule of rules) {
            const k = `${rule.selector}|${rule.scope}`;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(rule);
        }
        for (const group of groups.values()) {
            const scope = group[0].scope;
            const value = scope === 'global' ? '*' : (who?.[FIELD[scope]] ?? null);
            if (value === null) continue;
            const rule = group.find(r => r.id === value) ?? group.find(r => r.id === null);
            if (rule) out.push({ rule, scopeValue: value });
        }
        return out;
    }

    _rateRejection(tool, hit, result) {
        const seconds = GatewayError.retryAfterSeconds(result.retryAfterMs);
        this._metric('tool.limited', { toolName: tool, scope_type: hit.rule.scope, type: 'rate' });
        return new GatewayError(429, 'TOOL_RATE_LIMITED',
            `tool rate limit exceeded for "${tool}": ${hit.capacity} calls per minute for ${this._who(hit)} — retry in ${seconds}s`,
            { headers: { 'Retry-After': seconds }, details: { tool, scope: hit.rule.scope, type: 'rate', limit: hit.capacity, retryAfterMs: result.retryAfterMs } });
    }

    _quotaRejection(tool, hit, at) {
        const retryAfterMs = Math.max(0, hit.endMs - at);
        const seconds = GatewayError.retryAfterSeconds(retryAfterMs);
        this._metric('tool.limited', { toolName: tool, scope_type: hit.rule.scope, type: 'quota' });
        return new GatewayError(429, 'TOOL_QUOTA_EXCEEDED',
            `tool quota exceeded for "${tool}": ${hit.limit} calls per ${hit.rule.window} for ${this._who(hit)} — retry in ${seconds}s`,
            { headers: { 'Retry-After': seconds }, details: { tool, scope: hit.rule.scope, type: 'quota', limit: hit.limit, window: hit.rule.window, retryAfterMs } });
    }

    _who(hit) {
        return hit.rule.scope === 'global' ? 'everyone' : `${hit.rule.scope} "${hit.scopeValue}"`;
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks the call */ }
    }
};

module.exports.SCOPES = SCOPES;
module.exports.WINDOWS = WINDOWS;
