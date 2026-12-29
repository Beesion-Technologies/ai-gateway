// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * TenantAwareApiKeyRepository — resolves API keys through the Tenant/Account
 * hierarchy instead of the flat, adapter-only map used by ApiKeyRepository.
 *
 * Same duck-typed contract as ApiKeyRepository (getApiKey(username, adapterId))
 * so it's a drop-in replacement for Orchestrator's `apiKeyRepository` — see
 * GatewayFactory.buildApiKeyRepository(), selected via
 * persistence.usecases.apiKey.adapter = 'tenant'.
 *
 * Resolution: look up the Account the user belongs to and use its Tenant's
 * API key for the adapter — LLM keys live only on the Tenant.
 */
const KeySelector = require('../../../../application/core/routing/KeySelector.js');
const { filterKeys } = require('../../../../application/core/residency/Residency.js');

class TenantAwareApiKeyRepository {

    /**
     * @param {object} deps
     * @param {object} deps.accountService - AccountService instance.
     * @param {object} deps.tenantService  - TenantService instance.
     */
    constructor({ accountService, tenantService, keySelector = new KeySelector() } = {}) {
        this._accountService = accountService;
        this._tenantService  = tenantService;
        this._selector       = keySelector;
    }

    /**
     * The key a call uses among the Tenant's keys for the adapter (several keys:
     * load balancing — KeySelector, weighted, skipping keys cooling down).
     * With `regions` (data residency) only the keys whose `region` is one of them
     * (409 RESIDENCY_UNSATISFIABLE when the Tenant has keys but none there).
     * @returns {Promise<{ keyId: string, apiKey: string, keyRef: string, region: string|null }>}
     */
    async getApiKeyEntry(username, adapterId, { regions = null } = {}) {
        const account = await this._accountService.getByUsername(username);
        if (!account) throw new Error(`No account found for user "${username}"`);
        const keys = typeof this._tenantService.getLlmKeys === 'function'
            ? await this._tenantService.getLlmKeys(account.tenantId, adapterId)
            : [];
        const picked = this._selector.pick(filterKeys(keys, regions, adapterId));
        if (picked) return picked;
        throw new Error(`No API key found for adapter "${adapterId}" and user "${username}"`);
    }

    /** Outcome of a call made with a key (429 / 401-403 → cooldown). */
    reportKeyResult(keyRef, err) {
        this._selector.report(keyRef, err);
    }

    /**
     * @param {string} username  - e.g. 'user1'
     * @param {string} adapterId - e.g. 'Claude', 'OpenAI', 'Gemini'
     * @returns {Promise<string>} apiKey
     */
    async getApiKey(username, adapterId) {
        const account = await this._accountService.getByUsername(username);
        if (!account) throw new Error(`No account found for user "${username}"`);

        const tenantApiKey = await this._tenantService.getLlm(account.tenantId, adapterId);
        if (tenantApiKey) return tenantApiKey;

        throw new Error(`No API key found for adapter "${adapterId}" and user "${username}"`);
    }

    setApiKey() {
        throw new Error('[TenantAwareApiKeyRepository] use TenantService.setLlm instead');
    }

    /** API keys of this replica cooling down after a 429/401 (GET /admin/resilience). */
    keyCooldowns() {
        return this._selector?.status?.() ?? [];
    }
}

module.exports = TenantAwareApiKeyRepository;
