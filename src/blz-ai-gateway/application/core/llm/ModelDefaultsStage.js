// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');

/**
 * ModelDefaultsStage — parameters the gateway applies when the caller doesn't send them,
 * per LLM, per model and per virtual model (the "parameter profiles" of ai-gateway, without
 * a new entity). Editable at runtime (runtime config section `modelDefaults`).
 *
 *   modelDefaults:
 *     adapters:      { OpenAI: { promptCache: { key: session, retention: 24h } } }
 *     models:        { gpt-5-mini: { reasoningEffort: low, maxTokens: 2048 } }
 *     virtualModels: { smart: { temperature: 0.2 } }
 *
 * Priority: request > virtual model > model > LLM. Only unset fields are filled.
 * Parameters: temperature, maxTokens, topP, presencePenalty, frequencyPenalty, reasoningEffort,
 * stopSequences, promptCache.
 *
 * promptCache (OpenAI prompt caching): `key` session | user | tenant | off → `prompt_cache_key`
 * derived from the caller's conversation (parentSessionId first, so sub-agents share the parent's
 * cache), user or tenant — a hash, never a username; `retention` in_memory | 24h →
 * `prompt_cache_retention`. A client's own `prompt_cache_key` is kept but namespaced per caller.
 * Runs after the router (it needs the real model) and the conversation memory (the session).
 */
const PARAMS = {
    temperature: (v) => typeof v === 'number' && v >= 0 && v <= 2,
    maxTokens: (v) => Number.isInteger(v) && v > 0,
    topP: (v) => typeof v === 'number' && v > 0 && v <= 1,
    presencePenalty: (v) => typeof v === 'number' && v >= -2 && v <= 2,
    frequencyPenalty: (v) => typeof v === 'number' && v >= -2 && v <= 2,
    reasoningEffort: (v) => ['minimal', 'low', 'medium', 'high'].includes(v),
    stopSequences: (v) => Array.isArray(v) && v.every(s => typeof s === 'string'),
};
const CACHE_KEYS = ['session', 'user', 'tenant', 'off'];
const RETENTIONS = ['in_memory', '24h'];

function invalid(msg) {
    return Object.assign(new Error(`[modelDefaults] ${msg}`), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
}

function normalizeEntry(raw, where) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`${where} must be an object`);
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
        if (k === 'promptCache') {
            if (!v || typeof v !== 'object') throw invalid(`${where}.promptCache must be an object`);
            if (v.key !== undefined && !CACHE_KEYS.includes(v.key)) throw invalid(`${where}.promptCache.key must be one of ${CACHE_KEYS.join(', ')}`);
            if (v.retention !== undefined && !RETENTIONS.includes(v.retention)) throw invalid(`${where}.promptCache.retention must be one of ${RETENTIONS.join(', ')}`);
            out.promptCache = { ...(v.key ? { key: v.key } : {}), ...(v.retention ? { retention: v.retention } : {}) };
            continue;
        }
        if (!PARAMS[k]) throw invalid(`${where}.${k} is not a supported parameter (${[...Object.keys(PARAMS), 'promptCache'].join(', ')})`);
        if (!PARAMS[k](v)) throw invalid(`${where}.${k} has an invalid value ${JSON.stringify(v)}`);
        out[k] = v;
    }
    return out;
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

class ModelDefaultsStage {

    /** Validates a `modelDefaults` block. @throws 400 INVALID_RUNTIME_CONFIG */
    static normalize(raw = {}) {
        const cfg = raw ?? {};
        if (typeof cfg !== 'object' || Array.isArray(cfg)) throw invalid('must be an object { adapters, models, virtualModels }');
        const out = { adapters: {}, models: {}, virtualModels: {} };
        for (const k of Object.keys(cfg)) if (!(k in out)) throw invalid(`unknown section "${k}" (adapters, models, virtualModels)`);
        for (const section of Object.keys(out)) {
            for (const [name, entry] of Object.entries(cfg[section] ?? {})) out[section][name] = normalizeEntry(entry, `${section}.${name}`);
        }
        return out;
    }

    constructor(config = {}) {
        this.name = 'modelDefaults';
        this.setConfig(config);
    }

    setConfig(config) {
        this._cfg = ModelDefaultsStage.normalize(config);
    }

    get size() {
        return Object.keys(this._cfg.adapters).length + Object.keys(this._cfg.models).length + Object.keys(this._cfg.virtualModels).length;
    }

    /** The merged defaults for a call (LLM < model < virtual model). */
    resolve({ adapterId, model, virtualModel }) {
        const layers = [this._cfg.adapters[adapterId], this._cfg.models[model], virtualModel ? this._cfg.virtualModels[virtualModel] : null].filter(Boolean);
        const merged = {};
        for (const l of layers) {
            const { promptCache, ...rest } = l;
            Object.assign(merged, rest);
            if (promptCache) merged.promptCache = { ...(merged.promptCache ?? {}), ...promptCache };
        }
        return merged;
    }

    async before(ctx) {
        const request = ctx.request;
        const llm = request?.llm ?? {};
        const defaults = this.resolve({ adapterId: llm.id ?? ctx.adapterId, model: llm.model ?? ctx.model, virtualModel: ctx.virtualModel?.name ?? ctx.virtualModel ?? null });
        const { promptCache, ...params } = defaults;
        const nextLlm = { ...llm };
        let changed = false;
        for (const [k, v] of Object.entries(params)) {
            if (nextLlm[k] === undefined) { nextLlm[k] = v; changed = true; }
        }
        let cache = request.promptCache;
        if (cache?.key) {
            // The client's own key: kept, namespaced per caller so it can't steer another tenant's routing.
            cache = { ...cache, key: `c-${hash(`${this._owner(ctx)}|${cache.key}`)}` };
        } else if (promptCache?.key && promptCache.key !== 'off') {
            const key = this._cacheKey(ctx, promptCache.key);
            if (key) cache = { ...(cache ?? {}), key };
        }
        if (cache && !cache.retention && promptCache?.retention) cache = { ...cache, retention: promptCache.retention };
        if (changed || cache !== request.promptCache) ctx.request = { ...request, llm: nextLlm, ...(cache ? { promptCache: cache } : {}) };
    }

    _owner(ctx) {
        return ctx.caller?.tenantId ?? ctx.username ?? '-';
    }

    _cacheKey(ctx, scope) {
        if (scope === 'session') {
            const session = ctx.parentSessionId ?? ctx.sessionId;
            if (session) return `gw-${hash(`session|${ctx.username ?? '-'}|${session}`)}`;
            scope = 'user'; // no conversation: per user
        }
        if (scope === 'user') return ctx.username ? `gw-${hash(`user|${ctx.username}`)}` : null;
        if (scope === 'tenant') return `gw-${hash(`tenant|${this._owner(ctx)}`)}`;
        return null;
    }
}

module.exports = ModelDefaultsStage;
