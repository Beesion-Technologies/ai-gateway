// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const TenantResolver = require('./TenantResolver.js');

/**
 * TenantDomainResolver — resolves a request's caller (by username) to their
 * Tenant's domain allow-list, for filtering MCP tool/resource/prompt,
 * Agent/Skill, and LLM listings.
 *
 * The username → Account → Tenant walk is TenantResolver's, shared with the
 * other per-Tenant concerns (Secure Data configuration, API keys).
 *
 * Returning `null` is the explicit "don't filter" signal — used whenever
 * multi-tenancy isn't configured, the caller has no resolvable Tenant, or
 * the Tenant simply hasn't restricted itself to any domains. Every call site
 * treats `null` identically: skip filtering, return everything.
 */
module.exports = class TenantDomainResolver {

    /**
     * @param {object} deps
     * @param {object} [deps.accountService] - AccountService instance.
     * @param {object} [deps.tenantService]  - TenantService instance.
     */
    constructor({ accountService, tenantService } = {}) {
        this._tenants = new TenantResolver({ accountService, tenantService });
    }

    /**
     * @param {string} [username]
     * @returns {Promise<string[]|null>} the Tenant's domains, or null when
     *   there's nothing to filter by (fail open on a dangling tenantId).
     */
    async resolveDomains(username) {
        const tenant = await this._tenants.resolveTenant(username);
        return tenant?.domains?.length ? tenant.domains : null;
    }
};
