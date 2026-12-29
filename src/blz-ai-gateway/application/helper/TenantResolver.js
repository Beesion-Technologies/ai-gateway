// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * TenantResolver — resolves a request's caller (by username) to their Tenant:
 * username → Account → Tenant. The one lookup shared by every per-Tenant
 * concern (TenantDomainResolver for listing filters, Secure Data for the
 * Tenant's configuration version); TenantAwareApiKeyRepository does the same
 * walk for API keys.
 *
 * Returns null whenever multi-tenancy isn't configured or the caller has no
 * resolvable Tenant — callers decide what "no Tenant" means for them.
 */
module.exports = class TenantResolver {

    /**
     * @param {object} deps
     * @param {object} [deps.accountService] - AccountService instance.
     * @param {object} [deps.tenantService]  - TenantService instance.
     */
    constructor({ accountService, tenantService } = {}) {
        this._accountService = accountService;
        this._tenantService  = tenantService;
    }

    /** @returns {boolean} Whether Tenant/Account persistence is configured at all. */
    get enabled() {
        return Boolean(this._accountService && this._tenantService);
    }

    /**
     * @param {string} [username]
     * @returns {Promise<object|null>} The caller's Tenant, or null.
     */
    async resolveTenant(username) {
        if (!this.enabled || !username) return null;

        const account = await this._accountService.getByUsername(username);
        if (!account) return null;

        try {
            return await this._tenantService.get(account.tenantId);
        } catch {
            return null; // dangling tenantId (data inconsistency)
        }
    }
};
