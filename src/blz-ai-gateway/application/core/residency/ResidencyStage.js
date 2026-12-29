// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { modelAllowed, unsatisfiable } = require('./Residency.js');

/**
 * ResidencyStage — after `router`/`capabilities`: resolves the regions the caller's
 * prompts may go to (Tenant.residency → security.residency default) into
 * `ctx.residency`, and keeps only the models served in one of them (card
 * `models[].regions`). The key's region is checked when the key is picked
 * (LlmCallPipeline._resolveKey), so a candidate without a key in an allowed region
 * falls back to the next one like any missing key.
 *
 * Tenants are cached per replica for `ttlMs` (invalidate() after a change here).
 */
module.exports = class ResidencyStage {

    /**
     * @param {object} deps
     * @param {object} deps.llmProvider        - modelRegions(adapterId, model)
     * @param {object} [deps.callerDirectory]  - identify(ctx) → { tenantId }
     * @param {Function} [deps.tenantLookup]   - async tenantId → Tenant
     * @param {string[]|null} [deps.defaultRegions] - security.residency.regions
     */
    constructor({ llmProvider, callerDirectory = null, tenantLookup = null, defaultRegions = null, ttlMs = 30000, now = Date.now } = {}) {
        this.name = 'residency';
        this._llmProvider = llmProvider;
        this._callerDirectory = callerDirectory;
        this._tenantLookup = tenantLookup;
        this._defaultRegions = defaultRegions?.length ? defaultRegions : null;
        this._ttlMs = ttlMs;
        this._now = now;
        this._cache = new Map(); // tenantId → { regions, expires }
    }

    invalidate() { this._cache.clear(); }

    /** @returns {Promise<string[]|null>} the allowed regions for this call, null = unrestricted */
    async regionsFor(ctx) {
        let tenantId = null;
        if (this._callerDirectory && this._tenantLookup) tenantId = (await this._callerDirectory.identify(ctx))?.tenantId ?? null;
        if (tenantId) {
            const hit = this._cache.get(tenantId);
            let regions;
            if (hit && hit.expires > this._now()) regions = hit.regions;
            else {
                // A failed lookup must not open the gate: keep the last known value, or fail the call
                // (rather than run unrestricted) when there is none.
                let tenant;
                try { tenant = await this._tenantLookup(tenantId); } catch (err) { if (hit) return hit.regions ?? this._defaultRegions; throw err; }
                regions = tenant?.residency?.regions?.length ? tenant.residency.regions : null;
                this._cache.set(tenantId, { regions, expires: this._now() + this._ttlMs });
            }
            if (regions) return regions;
        }
        return this._defaultRegions;
    }

    async before(ctx) {
        const regions = await this.regionsFor(ctx);
        if (!regions) return;
        ctx.residency = regions;
        const allowed = (adapterId, model) => modelAllowed(this._llmProvider.modelRegions?.(adapterId, model) ?? null, regions);

        if (ctx.candidates?.length) {
            const usable = ctx.candidates.filter(c => allowed(c.adapterId, c.model));
            if (!usable.length) throw unsatisfiable(`no target of virtual model "${ctx.virtualModel}" is served in an allowed region (${regions.join(', ')})`, { model: ctx.virtualModel, regions });
            if (usable[0] !== ctx.candidates[0]) {
                const first = usable[0];
                ctx.request = { ...ctx.request, llm: { ...ctx.request.llm, id: first.adapterId, model: first.model } };
                ctx.adapterId = first.adapterId;
                ctx.model = first.model;
            }
            ctx.candidates = usable;
            return;
        }
        const { id, model } = ctx.request?.llm ?? {};
        if (!allowed(id, model)) throw unsatisfiable(`model "${model}" is not served in an allowed region (${regions.join(', ')})`, { model, regions });
    }
};
