// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const log = require('../../helper/Log.js').get('ToolResultCache');

const SCOPES = ['user', 'tenant', 'global'];

function invalid(message) {
    return Object.assign(new Error(`[toolCache] ${message}`), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
}

function pattern(glob) {
    return new RegExp(`^${String(glob).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

/** Canonical JSON (keys sorted), so { a, b } and { b, a } are the same call. */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}

/**
 * ToolResultCache — results of read-only MCP tools kept for a while, so the same question
 * (same tool, same arguments, same caller scope) doesn't hit the MCP server again.
 * Off unless a rule matches: caching a tool is the operator's decision, never a default.
 *
 *   toolCache:
 *     rules:
 *       - { tools: ['crm__get_*', 'catalog__*'], ttlSeconds: 300, scope: tenant }   # user (default) | tenant | global
 *       - { connections: [weather], ttlSeconds: 60, scope: global }
 *     maxEntryBytes: 65536
 *   persistence.usecases.responseCache: { adapter: redis, prefix: … }   # the store (shared with the LLM response cache)
 *
 * Never cached: error results (isError) and upstream errors, results larger than maxEntryBytes, a
 * tool whose tool policy says `sideEffect: write` (or idempotency `once`), and — on a connection
 * with `propagateAuth` — any scope but `user` (the result depends on the caller's own token).
 * The key is sha256(scope id | tool | canonical arguments after the policy's `inject`), so
 * nothing of one tenant (or user) is served to another. A store failure is a miss.
 * The last matching rule decides; `ttlSeconds: 0` turns caching off for what it matches.
 */
module.exports = class ToolResultCache {

    static normalize(raw = {}) {
        const rules = (raw?.rules ?? []).map((r, i) => {
            const where = `rules[${i}]`;
            if (!r || typeof r !== 'object') throw invalid(`${where} must be an object`);
            for (const f of ['tools', 'connections']) {
                if (r[f] !== undefined && (!Array.isArray(r[f]) || r[f].some(v => typeof v !== 'string' || !v))) throw invalid(`${where}.${f} must be a list of names`);
            }
            const ttlSeconds = r.ttlSeconds ?? 60;
            if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0 || ttlSeconds > 86400) throw invalid(`${where}.ttlSeconds must be 0..86400`);
            const scope = r.scope ?? 'user';
            if (!SCOPES.includes(scope)) throw invalid(`${where}.scope must be one of ${SCOPES.join(', ')}`);
            return { tools: r.tools?.map(pattern) ?? null, connections: r.connections ?? null, ttlSeconds, scope };
        });
        const maxEntryBytes = raw?.maxEntryBytes ?? 65536;
        if (!Number.isInteger(maxEntryBytes) || maxEntryBytes <= 0) throw invalid('maxEntryBytes must be a positive integer');
        return { rules, maxEntryBytes };
    }

    /**
     * @param {object} deps
     * @param {object} deps.store            - get(key) / set(key, value, ttlSeconds) (response cache stores)
     * @param {object} [deps.config]         - `toolCache`
     * @param {object} [deps.callerDirectory] - tenant of a username (scope tenant)
     * @param {object} [deps.toolPolicies]   - ToolPolicyEngine: rule(name) → { sideEffect, idempotency }
     */
    constructor({ store, config = {}, callerDirectory = null, toolPolicies = null, telemetry = null }) {
        this._store = store;
        this._callerDirectory = callerDirectory;
        this._toolPolicies = toolPolicies;
        this._telemetry = telemetry;
        this.setConfig(config);
    }

    setConfig(config = {}) {
        this._cfg = ToolResultCache.normalize(config);
    }

    get size() { return this._cfg.rules.length; }

    /** The rule for a tool call, or null (not cached). */
    ruleFor(name, connection) {
        let chosen = null;
        for (const r of this._cfg.rules) {
            if (r.tools && !r.tools.some(p => p.test(name))) continue;
            if (r.connections && !r.connections.includes(connection?.name)) continue;
            chosen = r;
        }
        if (!chosen || chosen.ttlSeconds === 0) return null;
        const policy = this._toolPolicies?.rule?.(name);
        if (policy && (policy.sideEffect === 'write' || policy.idempotency === 'once')) return null;
        if (connection?.propagateAuth && chosen.scope !== 'user') return { ...chosen, scope: 'user' };
        return chosen;
    }

    /**
     * Runs `invoke()` through the cache.
     * @returns {Promise<object>} the tool result (with `_meta.gateway.cache: hit` when served from it)
     */
    async wrap({ name, connection, args, metadata }, invoke) {
        const rule = this.ruleFor(name, connection);
        if (!rule) return invoke();
        const scopeId = await this._scopeId(rule.scope, metadata);
        if (scopeId === null) return invoke(); // no identity for a per-user/tenant cache: never shared
        const key = `tool|${crypto.createHash('sha256').update(`${scopeId}|${name}|${canonical(args)}`).digest('hex')}`;
        try {
            const hit = await this._store.get(key);
            if (hit) {
                this._metric('hit', name);
                const result = typeof hit === 'string' ? JSON.parse(hit) : hit;
                return { ...result, _meta: { ...(result._meta ?? {}), gateway: { ...(result._meta?.gateway ?? {}), cache: 'hit' } } };
            }
        } catch (err) {
            log.warn(`tool cache read failed (a miss): ${err.message}`);
        }
        this._metric('miss', name);
        const result = await invoke();
        if (result && !result.isError) {
            const text = JSON.stringify(result);
            if (Buffer.byteLength(text) <= this._cfg.maxEntryBytes) {
                Promise.resolve(this._store.set(key, text, rule.ttlSeconds)).catch(err => log.warn(`tool cache write failed: ${err.message}`));
            }
        }
        return result;
    }

    async _scopeId(scope, metadata) {
        if (scope === 'global') return 'global';
        const username = metadata?.origin?.username ?? null;
        if (!username) return null;
        if (scope === 'user') return `user:${username}`;
        const tenantId = (await this._callerDirectory?.resolve?.(username).catch(() => null))?.tenantId ?? null;
        return tenantId ? `tenant:${tenantId}` : `user:${username}`; // no Tenant → per user, never shared
    }

    _metric(result, toolName) {
        try { this._telemetry?.recordMetric('tool.cache.requests', 1, { result, toolName }); } catch { /* never breaks */ }
    }
};
