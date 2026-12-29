// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Price = require('./Price.js');
const ForbiddenError = require('../../helper/ForbiddenError.js');
const log = require('../../helper/Log.js').get('PriceCatalog');

function httpError(message, httpStatus, code) {
    return Object.assign(new Error(message), { httpStatus, code });
}

/**
 * PriceCatalog — the price of each model at any point in time.
 *
 * Two sources, merged per (LLM, model):
 *   - the adapter's card: `models[].price` (no effectiveFrom = always);
 *   - runtime records (IPriceRepository, persistence.usecases.llmPrice),
 *     append-only, each with its effectiveFrom.
 * The price of a call is the one with the latest effectiveFrom not after the
 * call — so a price change never rewrites the cost of past calls.
 *
 * priceFor() is synchronous and in-memory (it runs on every LLM call); the
 * runtime records are reloaded at most every `refreshMs`, triggered by use and
 * never awaited, keeping the last known ones if a reload fails. Without a
 * repository only card prices exist and setPrice() answers 404.
 */
module.exports = class PriceCatalog {

    /**
     * @param {object} deps
     * @param {object} deps.llmProvider            - LlmProvider (cards).
     * @param {object|null} [deps.repository]      - IPriceRepository, or null (card prices only).
     * @param {string[]|null} [deps.adminRoles]    - Roles allowed to set prices (security.finopsAdminRoles). null = any authenticated caller.
     * @param {number} [deps.refreshMs=30000]
     */
    constructor({ llmProvider, repository = null, adminRoles = null, refreshMs = 30000, now = Date.now }) {
        this._llmProvider = llmProvider;
        this._repository = repository;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._refreshMs = refreshMs;
        this._now = now;
        this._records = [];
        this._loadedAt = 0;
        this._refreshing = null;
    }

    /** Loads the runtime prices. Throws if they can't be read: costs must not start wrong. */
    async init() {
        if (!this._repository) return this;
        await this._repository.init?.();
        await this._load();
        return this;
    }

    get runtimeEnabled() {
        return Boolean(this._repository);
    }

    /**
     * Price in effect for a call. O(records of that model), no I/O.
     * @param {string} adapterId
     * @param {string|null} model - The model sent to the provider; null → the card's default model.
     * @param {number|Date} [at=now]
     * @returns {{ price: object, source: 'card'|'runtime', version: string, model: string }|null}
     */
    priceFor(adapterId, model, at = this._now()) {
        this._touch();
        const resolvedModel = model ?? this._defaultModel(adapterId);
        if (!adapterId || !resolvedModel) return null;
        const when = new Date(at).toISOString();
        let candidates = this._candidates(adapterId, resolvedModel).filter(c => !c.price.effectiveFrom || c.price.effectiveFrom <= when);
        // A dated snapshot without its own price (gpt-4o-2024-11-20, gemini-2.5-flash-001) takes its base model's.
        const base = PriceCatalog.baseModel(resolvedModel);
        if (!candidates.length && base) candidates = this._candidates(adapterId, base).filter(c => !c.price.effectiveFrom || c.price.effectiveFrom <= when);
        if (!candidates.length) return null;
        const chosen = candidates.reduce((a, b) => ((a.price.effectiveFrom ?? '') >= (b.price.effectiveFrom ?? '') ? a : b));
        return { price: chosen.price, source: chosen.source, version: Price.version(chosen.price), model: resolvedModel };
    }

    /**
     * Current price of every model that has one (card + runtime), for GET /llm/prices.
     * @returns {object[]} [{ adapterId, model, price, source, version }]
     */
    list() {
        this._touch();
        const keys = new Map();
        for (const adapter of this._adapters()) {
            for (const m of adapter.card?.models ?? []) keys.set(`${adapter.id}|${m.id}`, [adapter.id, m.id]);
        }
        for (const r of this._records) keys.set(`${r.adapterId}|${r.model}`, [r.adapterId, r.model]);
        const out = [];
        for (const [adapterId, model] of keys.values()) {
            const current = this.priceFor(adapterId, model);
            if (current) out.push({ adapterId, model, price: current.price, source: current.source, version: current.version });
        }
        return out.sort((a, b) => (a.adapterId + a.model).localeCompare(b.adapterId + b.model));
    }

    /**
     * Every price a model has had (card first, then runtime, oldest first), and the current one.
     */
    history(adapterId, model) {
        this._touch();
        const modelId = this._providerModel(adapterId, model);
        const entries = this._candidates(adapterId, modelId)
            .sort((a, b) => (a.price.effectiveFrom ?? '').localeCompare(b.price.effectiveFrom ?? ''))
            .map(c => ({ price: c.price, source: c.source, version: Price.version(c.price), updatedAt: c.updatedAt ?? null, updatedBy: c.updatedBy ?? null }));
        return { adapterId, model: modelId, current: this.priceFor(adapterId, modelId), history: entries };
    }

    /**
     * Adds a runtime price (append-only). effectiveFrom defaults to now.
     * @returns {Promise<object>} the stored record
     */
    async setPrice(adapterId, model, rawPrice, metadata = {}) {
        if (!this._repository) throw httpError('runtime prices are not configured (persistence.usecases.llmPrice)', 404, 'PRICES_NOT_CONFIGURED');
        this._authorize(metadata);
        if (!this._llmProvider.adapters?.has?.(adapterId)) throw httpError(`LLM "${adapterId}" is not registered`, 404, 'LLM_NOT_REGISTERED');
        const modelId = this._providerModel(adapterId, model);
        if (!modelId) throw httpError('model is required', 400, 'INVALID_PRICE');
        const price = Price.normalize(rawPrice);
        const effectiveFrom = price.effectiveFrom ?? new Date(this._now()).toISOString();
        const record = {
            adapterId,
            model: modelId,
            price: { ...price, effectiveFrom },
            effectiveFrom,
            updatedAt: new Date(this._now()).toISOString(),
            updatedBy: metadata?.origin?.username ?? null,
        };
        const inserted = await this._repository.insert(record);
        if (!inserted) throw httpError(`a price for "${adapterId}/${modelId}" effective from ${effectiveFrom} already exists`, 409, 'PRICE_EXISTS');
        this._records = [...this._records, record];
        log.info(`price of ${adapterId}/${modelId} set from ${effectiveFrom} by ${record.updatedBy ?? 'unknown'}`, { input: price.input, output: price.output });
        return record;
    }

    /**
     * Withdraws a runtime price that is not in effect yet (effectiveFrom in the future) — a price
     * loaded by mistake. A price that has been in effect is never removed: past costs keep it.
     * @returns {Promise<object>} the removed record
     */
    async retirePrice(adapterId, model, effectiveFrom, metadata = {}) {
        if (!this._repository) throw httpError('runtime prices are not configured (persistence.usecases.llmPrice)', 404, 'PRICES_NOT_CONFIGURED');
        this._authorize(metadata);
        const modelId = this._providerModel(adapterId, model);
        const when = new Date(effectiveFrom ?? '');
        if (Number.isNaN(when.getTime())) throw httpError('effectiveFrom (the price to withdraw) must be a date', 400, 'INVALID_PRICE');
        const iso = when.toISOString();
        await this._load();
        const record = this._records.find(r => r.adapterId === adapterId && r.model === modelId && r.effectiveFrom === iso);
        if (!record) throw httpError(`no runtime price of "${adapterId}/${modelId}" effective from ${iso}`, 404, 'PRICE_NOT_FOUND');
        if (iso <= new Date(this._now()).toISOString()) throw httpError(`the price of "${adapterId}/${modelId}" from ${iso} is already in effect: add a new one instead`, 409, 'PRICE_IN_EFFECT');
        await this._repository.remove(record);
        this._records = this._records.filter(r => r !== record);
        log.info(`future price of ${adapterId}/${modelId} from ${iso} withdrawn by ${metadata?.origin?.username ?? 'unknown'}`);
        return record;
    }

    /** `gpt-4o-2024-11-20` → `gpt-4o`, `gemini-2.5-flash-001` → `gemini-2.5-flash`; null when not a dated/numbered snapshot. */
    static baseModel(model) {
        const m = /^(.+?)-(\d{4}-\d{2}-\d{2}|\d{8}|\d{3})$/.exec(String(model ?? ''));
        return m ? m[1] : null;
    }

    // ─── Internals ───────────────────────────────────────────────────────────

    _adapters() {
        return [...(this._llmProvider.adapters?.values?.() ?? [])];
    }

    _cardModel(adapterId, model) {
        const adapter = this._llmProvider.adapters?.get?.(adapterId);
        return (adapter?.card?.models ?? []).find(m => m.id === model) ?? null;
    }

    _defaultModel(adapterId) {
        const models = this._llmProvider.adapters?.get?.(adapterId)?.card?.models ?? [];
        return (models.find(m => m.default) ?? models[0])?.id ?? null;
    }

    /** The id the provider sees: a catalog id declared as "{adapterId}/{model}" loses its prefix. */
    _providerModel(adapterId, model) {
        if (!model) return null;
        const prefix = `${adapterId}/`;
        const bare = model.startsWith(prefix) && !this._cardModel(adapterId, model) ? model.slice(prefix.length) : model;
        return this._catalogId(adapterId, bare); // a card declaring "{adapterId}/{bare}" keeps its prices under that id
    }

    /**
     * The id a model's prices are kept under: the card's own id. A call names a model declared as
     * "{adapterId}/{model}" (ElevenLabs/agent, AzureOpenAI/<deployment>) without its prefix — the
     * id the provider sees — so that bare id is looked up with the prefix when the card has it.
     */
    _catalogId(adapterId, model) {
        if (this._cardModel(adapterId, model)) return model;
        const prefixed = `${adapterId}/${model}`;
        return this._cardModel(adapterId, prefixed) ? prefixed : model;
    }

    _candidates(adapterId, requested) {
        const out = [];
        const model = this._catalogId(adapterId, requested);
        const card = this._cardModel(adapterId, model);
        if (card?.price) {
            try {
                out.push({ source: 'card', price: Price.normalize(card.price) });
            } catch (err) {
                log.warn(`invalid card price for ${adapterId}/${model} ignored: ${err.message}`);
            }
        }
        for (const r of this._records) {
            if (r.adapterId === adapterId && (r.model === model || r.model === requested)) out.push({ source: 'runtime', price: { ...r.price, effectiveFrom: r.effectiveFrom }, updatedAt: r.updatedAt, updatedBy: r.updatedBy });
        }
        return out;
    }

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(role => this._adminRoles.includes(role))) {
            throw new ForbiddenError('only security.finopsAdminRoles can set prices', 'PRICE_FORBIDDEN');
        }
    }

    async _load() {
        this._records = await this._repository.list();
        this._loadedAt = this._now();
    }

    _touch() {
        if (!this._repository || this._refreshing || this._now() - this._loadedAt < this._refreshMs) return;
        this._refreshing = this._load()
            .catch(err => {
                this._loadedAt = this._now(); // back off; keep the last known prices
                log.error(`price refresh failed, keeping what this replica knew: ${err.message}`);
            })
            .finally(() => { this._refreshing = null; });
    }
};
