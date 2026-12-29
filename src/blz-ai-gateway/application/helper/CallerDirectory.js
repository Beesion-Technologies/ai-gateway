// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * CallerDirectory — username → { accountId, tenantId }, cached for `ttlMs`
 * (the lookup runs on every LLM call that has limits). Failed lookups are
 * cached too, as "unknown", so a down account store doesn't get hammered.
 * Without an AccountService every caller is unknown.
 */
module.exports = class CallerDirectory {

    constructor({ accountService = null, ttlMs = 60000, now = Date.now } = {}) {
        this._accountService = accountService;
        this._ttlMs = ttlMs;
        this._now = now;
        this._cache = new Map();
    }

    /**
     * Who is making an LLM call (pipeline CallContext): username, credentialId,
     * agentName, rootTaskId + accountId/tenantId. Resolved once per call — the
     * first stage that needs it sets ctx.caller and the others reuse it.
     */
    async identify(ctx) {
        if (ctx.caller) return ctx.caller;
        ctx.caller = {
            username: ctx.username ?? null,
            credentialId: ctx.metadata?.origin?.credentialId ?? null,
            agentName: ctx.agentName ?? null,
            rootTaskId: ctx.rootTaskId ?? null,
            ...(await this.resolve(ctx.username)),
        };
        return ctx.caller;
    }

    /** @returns {Promise<{ accountId: string|null, tenantId: string|null }>} */
    async resolve(username) {
        if (!username || !this._accountService) return { accountId: null, tenantId: null };
        const hit = this._cache.get(username);
        if (hit && hit.expires > this._now()) return hit.value;
        let account = null;
        try { account = await this._accountService.getByUsername(username); } catch { account = null; }
        const value = { accountId: account?.id ?? null, tenantId: account?.tenantId ?? null };
        this._cache.set(username, { value, expires: this._now() + this._ttlMs });
        if (this._cache.size > 50000) this._cache.delete(this._cache.keys().next().value);
        return value;
    }
};
