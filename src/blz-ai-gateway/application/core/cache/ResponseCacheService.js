// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const log = require('../../helper/Log.js').get('ResponseCache');

/**
 * ResponseCacheService — exact response cache of LLM calls. Opt-in:
 * nothing is cached unless a rule enables it.
 *
 *   cache:
 *     defaultTtlSeconds: 3600
 *     maxEntryBytes: 262144
 *     allowNonDeterministic: false   # true = also cache calls asking temperature > 0
 *     rules:                         # the LAST matching rule decides
 *       - { models: ['*'], enabled: false }
 *       - { tenants: [acme], models: [claude-haiku-4-5], routes: [llm.call], enabled: true, ttlSeconds: 86400 }
 *       - { llms: [Claude], enabled: true }   # every model of an LLM (its adapter id), now and added later
 *   persistence.usecases.responseCache: { adapter: redis, prefix: "gw:cache:" }   # or memory
 *
 * Safety, by construction:
 *   - the key is computed over the request AFTER Secure Data protection, and the
 *     value is the provider's response BEFORE restore: no real value is ever
 *     stored, and a hit is restored with the current caller's own session;
 *   - the key always includes the caller's tenant: never shared across tenants;
 *   - only clean answers are stored (stop reason end_turn/tool_use).
 * The client can ask per call (`X-Gateway-Cache` header): use (default) |
 * bypass (no read, no write) | refresh (no read, write).
 *
 * Semantic cache, on top — off unless `cache.semantic.enabled` AND the
 * matching rule says `semantic: true`:
 *   cache.semantic: { enabled, embeddingModel, threshold: 0.95, maxMessages: 1 }
 *   persistence.usecases.semanticCache: { adapter: qdrant, collection } (or memory)
 * After an exact miss, the last user message — already protected — is embedded and
 * looked up in a namespace = tenant | LLM | model | everything else of the request
 * (system, tools, response format, sampling, earlier turns): only the last question
 * may differ. Only short conversations (≤ maxMessages non-system messages) whose
 * last message is plain user text, never with tool calls/results. A match with
 * score ≥ threshold is a `semantic_hit`. Risk: false positives — keep the threshold
 * high and enable it only where near-duplicate questions are expected.
 */
const MODES = new Set(['use', 'bypass', 'refresh']);
const CACHEABLE_STOP = new Set(['end_turn', 'tool_use']);

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

const asList = (v) => (v === undefined || v === null ? null : (Array.isArray(v) ? v : [v]).map(String));
const matches = (list, value) => !list || list.includes('*') || (value !== null && value !== undefined && list.includes(String(value)));

class ResponseCacheService {

    /** @throws {Error} on an invalid `cache` block (build() fails, like other config errors). */
    static normalizeRules(rules = []) {
        if (!Array.isArray(rules)) throw new Error('[ResponseCache] cache.rules must be a list');
        return rules.map((r, i) => {
            if (!r || typeof r.enabled !== 'boolean') throw new Error(`[ResponseCache] cache.rules[${i}].enabled (true|false) is required`);
            if (r.ttlSeconds !== undefined && r.ttlSeconds !== null && !(Number.isInteger(r.ttlSeconds) && r.ttlSeconds > 0)) throw new Error(`[ResponseCache] cache.rules[${i}].ttlSeconds must be a positive integer`);
            if (r.semantic !== undefined && typeof r.semantic !== 'boolean') throw new Error(`[ResponseCache] cache.rules[${i}].semantic must be true or false`);
            return { llms: asList(r.llms), models: asList(r.models), tenants: asList(r.tenants), routes: asList(r.routes), enabled: r.enabled, ttlSeconds: r.ttlSeconds ?? null, semantic: r.semantic === true };
        });
    }

    constructor({ store, callerDirectory = null, telemetry = null, defaultTtlSeconds = 3600, maxEntryBytes = 262144, allowNonDeterministic = false, rules = [], semantic = null }) {
        // semantic: { vectorStore, embeddingModel, threshold, maxMessages } or null
        this._semantic = semantic?.vectorStore && semantic.embeddingModel
            ? { threshold: 0.95, maxMessages: 1, ...semantic }
            : null;
        this._store = store;
        this._callerDirectory = callerDirectory;
        this._telemetry = telemetry;
        this._defaultTtl = defaultTtlSeconds;
        this._maxEntryBytes = maxEntryBytes;
        this._allowNonDeterministic = allowNonDeterministic === true;
        this._rules = ResponseCacheService.normalizeRules(rules);
    }

    /** Runtime config: replaces rules and limits; the semantic store wiring stays. Validates first. */
    setConfig({ rules = [], defaultTtlSeconds = 3600, maxEntryBytes = 262144, allowNonDeterministic = false } = {}) {
        const normalized = ResponseCacheService.normalizeRules(rules);
        this._rules = normalized;
        this._defaultTtl = defaultTtlSeconds;
        this._maxEntryBytes = maxEntryBytes;
        this._allowNonDeterministic = allowNonDeterministic === true;
    }

    /** Last matching rule for this call, or null. */
    rule({ llm = null, model, tenantId, route }) {
        let found = null;
        for (const r of this._rules) {
            if (matches(r.llms, llm) && matches(r.models, model) && matches(r.tenants, tenantId) && matches(r.routes, route)) found = r;
        }
        return found;
    }

    /** sha256 over tenant | LLM | model | canonical protected request (identity and transport fields left out). */
    static key({ tenantId, adapterId, model, request }) {
        const { llm = {}, stream, user, metadata, promptCache, ...rest } = request ?? {};
        const { id, model: _m, username, ...sampling } = llm;
        const material = `${tenantId ?? '-'}|${adapterId ?? '-'}|${model ?? '-'}|${canonical({ ...rest, llm: sampling })}`;
        return crypto.createHash('sha256').update(material).digest('hex');
    }

    /** The question a semantic lookup embeds, or null when the conversation isn't eligible. */
    semanticQuestion(request) {
        const messages = (request.messages ?? []).filter(m => m.role !== 'system');
        if (!messages.length || messages.length > this._semantic.maxMessages) return null;
        if (messages.some(m => m.role === 'tool' || m.tool_calls?.length)) return null;
        const last = messages[messages.length - 1];
        return last.role === 'user' && typeof last.content === 'string' && last.content.trim() ? last.content : null;
    }

    /** Everything but the last question, hashed: two calls share a namespace only if that is all that differs. */
    static semanticNamespace({ tenantId, adapterId, model, request }) {
        return ResponseCacheService.key({ tenantId, adapterId, model, request: { ...request, messages: request.messages.slice(0, -1) } });
    }

    /**
     * Before the provider is called, with the protected request. Returns null when
     * the cache doesn't apply to this call (no enabled rule); otherwise
     * { status: 'hit'|'semantic_hit'|'miss'|'refresh'|'bypass', key, ttlSeconds, response?, score? }.
     * @param {object} [deps]
     * @param {(model: string, texts: string[]) => Promise<number[][]>} [deps.embed] - embeddings for the semantic cache
     */
    async lookup(ctx, request, mode = 'use', { embed = null } = {}) {
        const caller = this._callerDirectory ? await this._callerDirectory.identify(ctx) : { tenantId: null };
        const model = ctx.virtualModel ?? request.llm?.model ?? ctx.model;
        const rule = this.rule({ llm: request.llm?.id ?? null, model, tenantId: caller?.tenantId ?? null, route: ctx.route });
        if (!rule?.enabled) return null;

        const entry = { status: 'miss', key: null, ttlSeconds: rule.ttlSeconds ?? this._defaultTtl, model, tenantId: caller?.tenantId ?? null };
        const temperature = request.llm?.temperature;
        if (!MODES.has(mode) || mode === 'bypass' || (!this._allowNonDeterministic && typeof temperature === 'number' && temperature > 0)) {
            entry.status = 'bypass';
            return this._count(entry);
        }
        entry.key = ResponseCacheService.key({ tenantId: entry.tenantId, adapterId: request.llm?.id, model, request });
        if (mode === 'refresh') {
            entry.status = 'refresh';
        } else {
            try {
                const raw = await this._store.get(entry.key);
                if (raw) {
                    entry.status = 'hit';
                    entry.response = JSON.parse(raw);
                }
            } catch (err) {
                // A cache that is down never breaks the call: it is a miss.
                log.warn(`cache read failed: ${err.message}`);
                this._metric('cache.store_errors', { direction: 'read' });
            }
        }
        if (entry.status !== 'hit' && this._semantic && rule.semantic && embed) await this._semanticLookup(entry, request, mode, embed);
        return this._count(entry);
    }

    /** Fills entry.semantic (namespace + vector, to store the answer later) or turns the entry into a semantic hit. Never throws. */
    async _semanticLookup(entry, request, mode, embed) {
        const question = this.semanticQuestion(request);
        if (!question) return;
        try {
            const [vector] = await embed(this._semantic.embeddingModel, [question]);
            if (!Array.isArray(vector) || !vector.length) return;
            const namespace = ResponseCacheService.semanticNamespace({ tenantId: entry.tenantId, adapterId: request.llm?.id, model: entry.model, request });
            entry.semantic = { namespace, vector };
            if (mode === 'refresh') return;
            const [best] = await this._semantic.vectorStore.search(namespace, vector, { limit: 1, minScore: this._semantic.threshold });
            if (best?.payload) {
                entry.status = 'semantic_hit';
                entry.score = best.score;
                entry.response = JSON.parse(best.payload);
            }
        } catch (err) {
            log.warn(`semantic cache lookup failed: ${err.message}`);
            this._metric('cache.store_errors', { direction: 'semantic_read' });
        }
    }

    /** After a successful provider call (miss/refresh): stores the protected response. Never throws. */
    async store(entry, providerResponse) {
        if (!entry?.key || (entry.status !== 'miss' && entry.status !== 'refresh')) return false;
        if (!providerResponse || !CACHEABLE_STOP.has(providerResponse.stopReason)) return false;
        const value = JSON.stringify({ message: providerResponse.message ?? null, toolCalls: providerResponse.toolCalls ?? [], stopReason: providerResponse.stopReason });
        if (Buffer.byteLength(value) > this._maxEntryBytes) return false;
        let stored = false;
        try {
            await this._store.set(entry.key, value, entry.ttlSeconds);
            stored = true;
        } catch (err) {
            log.warn(`cache write failed: ${err.message}`);
            this._metric('cache.store_errors', { direction: 'write' });
        }
        if (entry.semantic) {
            try {
                await this._semantic.vectorStore.upsert(entry.semantic.namespace, entry.key, entry.semantic.vector, value, entry.ttlSeconds);
            } catch (err) {
                log.warn(`semantic cache write failed: ${err.message}`);
                this._metric('cache.store_errors', { direction: 'semantic_write' });
            }
        }
        return stored;
    }

    /** A hit as a provider response: no tokens were spent (cost 0; quotas count the request only). */
    static asResponse(cached, startedAt) {
        return {
            message: cached.message ?? null,
            toolCalls: cached.toolCalls ?? [],
            stopReason: cached.stopReason ?? 'end_turn',
            question: null,
            usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 0 },
            latency: Date.now() - startedAt,
        };
    }

    _count(entry) {
        this._metric('cache.requests', { result: entry.status, model: entry.model, tenant: entry.tenantId });
        return entry;
    }

    _metric(name, attrs) {
        try { this._telemetry?.recordMetric(name, 1, attrs); } catch { /* never breaks the call */ }
    }

    async close() {
        await this._store?.close?.();
        await this._semantic?.vectorStore?.close?.();
    }
}

module.exports = ResponseCacheService;
