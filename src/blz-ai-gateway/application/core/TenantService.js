// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * TenantService — application service for Tenant management.
 *
 * Owns the only code path that encrypts/decrypts a Tenant's API keys —
 * ITenantRepository implementations store/return ciphertext only, never
 * plaintext. Receives metadata on every method for audit purposes, matching
 * ConversationService's convention.
 */
const { validateRegion, validateRegions } = require('./residency/Residency.js');
const { validateBaseUrl, hostAllowed } = require('../helper/BaseUrl.js');
const TenantLlmLimiter = require('./resilience/TenantLlmLimiter.js');

module.exports = class TenantService {

    /**
     * @param {object} tenantRepository - ITenantRepository implementation.
     * @param {object} apiKeyCipher     - ApiKeyCipher instance.
     */
    constructor(tenantRepository, apiKeyCipher, { baseUrlAllowedHosts = null } = {}) {
        this._baseUrlOpts = { allowedHosts: baseUrlAllowedHosts };
        this._tenantRepository = tenantRepository;
        this._cipher           = apiKeyCipher;
    }

    set Connection(connection) { this._tenantRepository.Connection = connection; }

    async create(name, description = '', metadata = {}) {
        return this._tenantRepository.create(name, description);
    }

    async get(id, metadata = {}) {
        return this._tenantRepository.get(id);
    }

    async list(metadata = {}) {
        return this._tenantRepository.list();
    }

    /** Renames a Tenant and/or changes its description. */
    async update(id, { name, description }, metadata = {}) {
        if (!name) throw Object.assign(new Error('name is required'), { httpStatus: 400 });
        return this._tenantRepository.update(id, { name, description });
    }

    async remove(id, metadata = {}) {
        return this._tenantRepository.remove(id);
    }

    /**
     * @param {string} tenantId
     * @param {string} adapterId
     * @param {string} plainApiKey
     * @param {string|null} [plan] - Informational label for which plan/tier
     *   this key belongs to (e.g. 'free', 'paid') — different Tenants can
     *   hold a different plan for the same adapter since each has its own
     *   key. Purely descriptive, never interpreted by the gateway.
     */
    async setLlm(tenantId, adapterId, plainApiKey, plan = null, metadata = {}) {
        const existing = await this._tenantRepository.getLlm(tenantId, adapterId);
        return this._tenantRepository.setLlm(tenantId, adapterId, {
            apiKey: await this._cipher.encrypt(plainApiKey),
            status: 'enabled',
            errorMessage: null,
            plan,
            // Extra keys (addLlmKey) and the default key's region survive replacing the default key.
            ...(existing && typeof existing === 'object' && existing.keys?.length ? { keys: existing.keys } : {}),
            ...(existing && typeof existing === 'object' && existing.region ? { region: existing.region } : {}),
            ...(existing && typeof existing === 'object' && existing.limits ? { limits: existing.limits } : {}),
        });
    }

    async getLlm(tenantId, adapterId, metadata = {}) {
        const entry = await this._tenantRepository.getLlm(tenantId, adapterId);
        if (entry?.status === 'disabled') return null;
        const encrypted = typeof entry === 'string' ? entry : entry?.apiKey;
        return encrypted ? this._cipher.decrypt(encrypted) : null; // a Promise with an external provider
    }

    /**
     * Enables or disables an LLM adapter for this Tenant, keeping its API key —
     * a disabled one stays listed, never callable (getLlm() returns null), and
     * enabling it again needs no new key. Enabling an entry that has no key
     * (e.g. one markLlmDisabled() left) is rejected: set a key with setLlm().
     */
    async setLlmEnabled(tenantId, adapterId, enabled, metadata = {}) {
        const entry = await this._tenantRepository.getLlm(tenantId, adapterId);
        if (!entry) throw Object.assign(new Error(`LLM ${adapterId} is not configured for this tenant`), { httpStatus: 404 });
        const current = typeof entry === 'string' ? { apiKey: entry, plan: null } : entry;
        if (enabled && !current.apiKey) throw Object.assign(new Error(`LLM ${adapterId} has no API key: set one to enable it`), { httpStatus: 400 });
        return this._tenantRepository.setLlm(tenantId, adapterId, {
            apiKey: current.apiKey ?? null,
            status: enabled ? 'enabled' : 'disabled',
            errorMessage: enabled ? null : (current.errorMessage ?? null),
            plan: current.plan ?? null,
            ...(current.keys?.length ? { keys: current.keys } : {}),
        });
    }

    async removeLlm(tenantId, adapterId, metadata = {}) {
        return this._tenantRepository.removeLlm(tenantId, adapterId);
    }

    /**
     * Marks an LLM adapter as disabled for this Tenant, without an API key —
     * used when a configured LLM turns out unusable (e.g. bad/missing seed
     * config, an invalid key) so it still shows up in listLlms() with a
     * reason, instead of just silently missing. Still visible, never callable
     * (getLlm() returns null for it, same as if nothing were configured).
     * @param {string} tenantId
     * @param {string} adapterId
     * @param {string} errorMessage - Why this adapter is disabled.
     * @param {string|null} [plan] - Same informational plan/tier label as setLlm().
     */
    async markLlmDisabled(tenantId, adapterId, errorMessage, plan = null, metadata = {}) {
        return this._tenantRepository.setLlm(tenantId, adapterId, {
            apiKey: null,
            status: 'disabled',
            errorMessage,
            plan,
        });
    }

    /**
     * Lists the LLM adapters configured for this Tenant, enabled or disabled.
     * Never exposes ciphertext — only status, the informational plan label and,
     * per key, { id, status, weight, label }.
     * @returns {Promise<Array<{adapterId, status, errorMessage, plan, keys}>>}
     */
    async listLlms(id, metadata = {}) {
        const tenant = await this._tenantRepository.get(id);
        return Object.entries(tenant.llms ?? {}).map(([adapterId, entry]) => {
            const base = typeof entry === 'string'
                ? { adapterId, status: 'enabled', errorMessage: null, plan: null }
                : { adapterId, status: entry.status ?? 'enabled', errorMessage: entry.errorMessage ?? null, plan: entry.plan ?? null };
            if (typeof entry === 'object' && entry.limits) base.limits = entry.limits;
            return { ...base, keys: this._keysOf(entry).map(({ id: keyId, status, weight, label, region, baseUrl }) => ({ id: keyId, status, weight, label, region, ...(baseUrl ? { baseUrl } : {}) })) };
        });
    }

    /**
     * Re-encrypts every stored LLM provider key that the current cipher marks as legacy
     * (LayeredCipher.needsMigration — e.g. AES values after moving to OpenBao transit).
     * Idempotent. @returns {Promise<{ tenants: number, keys: number }>}
     */
    async reencryptAll() {
        if (typeof this._cipher.needsMigration !== 'function') return { tenants: 0, keys: 0 };
        let keys = 0;
        const tenants = await this._tenantRepository.list();
        for (const tenant of tenants ?? []) {
            for (const [adapterId, raw] of Object.entries(tenant.llms ?? {})) {
                let changed = false;
                const entry = typeof raw === 'string' ? { apiKey: raw, status: 'enabled' } : structuredClone(raw);
                if (this._cipher.needsMigration(entry.apiKey)) { entry.apiKey = await this._cipher.encrypt(await this._cipher.decrypt(entry.apiKey)); changed = true; keys++; }
                for (const k of entry.keys ?? []) {
                    if (this._cipher.needsMigration(k.apiKey)) { k.apiKey = await this._cipher.encrypt(await this._cipher.decrypt(k.apiKey)); changed = true; keys++; }
                }
                if (changed) await this._tenantRepository.setLlm(tenant.id, adapterId, entry);
            }
        }
        return { tenants: (tenants ?? []).length, keys };
    }

    // ─── Several API keys per LLM (load balancing) ───────────────────
    //
    // The key set with setLlm() is the key "default"; more keys live in the same
    // entry's `keys` list ({ id, apiKey (ciphertext), status, weight, label }), so
    // tenants stored before this change keep working untouched.

    /** All keys of an entry, "default" first (ciphertext). @private */
    _keysOf(entry) {
        if (!entry) return [];
        if (typeof entry === 'string') return [{ id: 'default', apiKey: entry, status: 'enabled', weight: 1, label: null, region: null }];
        const keys = [];
        if (entry.apiKey) keys.push({ id: 'default', apiKey: entry.apiKey, status: entry.status ?? 'enabled', weight: entry.weight ?? 1, label: entry.label ?? null, region: entry.region ?? null, ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}) });
        for (const k of entry.keys ?? []) keys.push({ id: k.id, apiKey: k.apiKey, status: k.status ?? 'enabled', weight: k.weight ?? 1, label: k.label ?? null, region: k.region ?? null, ...(k.baseUrl ? { baseUrl: k.baseUrl } : {}) });
        return keys;
    }

    async _entry(tenantId, adapterId) {
        const entry = await this._tenantRepository.getLlm(tenantId, adapterId);
        if (!entry) throw Object.assign(new Error(`LLM ${adapterId} is not configured for this tenant`), { httpStatus: 404, code: 'LLM_NOT_CONFIGURED' });
        return typeof entry === 'string' ? { apiKey: entry, status: 'enabled', errorMessage: null, plan: null } : { ...entry };
    }

    /**
     * Adds an API key to an LLM already configured for the Tenant (setLlm first).
     * @returns {Promise<{ keyId: string }>}
     */
    async addLlmKey(tenantId, adapterId, plainApiKey, { weight = 1, label = null, region = null, baseUrl = null } = {}, metadata = {}) {
        if (typeof plainApiKey !== 'string' || !plainApiKey) throw Object.assign(new Error('apiKey is required'), { httpStatus: 400, code: 'INVALID_LLM_KEY' });
        if (!Number.isFinite(weight) || weight <= 0) throw Object.assign(new Error('weight must be > 0'), { httpStatus: 400, code: 'INVALID_LLM_KEY' });
        const entry = await this._entry(tenantId, adapterId);
        const keyId = `key-${require('crypto').randomUUID().slice(0, 8)}`;
        entry.keys = [...(entry.keys ?? []), { id: keyId, apiKey: await this._cipher.encrypt(plainApiKey), status: 'enabled', weight, label, region: validateRegion(region), ...(baseUrl ? { baseUrl: validateBaseUrl(baseUrl, this._baseUrlOpts) } : {}) }];
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { keyId };
    }

    async removeLlmKey(tenantId, adapterId, keyId, metadata = {}) {
        if (keyId === 'default') throw Object.assign(new Error('the default key is replaced with PUT /tenants/{id}/llms/{adapterId} or removed with the LLM'), { httpStatus: 400, code: 'INVALID_LLM_KEY' });
        const entry = await this._entry(tenantId, adapterId);
        const keys = entry.keys ?? [];
        if (!keys.some(k => k.id === keyId)) throw Object.assign(new Error(`key ${keyId} not found`), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
        entry.keys = keys.filter(k => k.id !== keyId);
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { keyId, removed: true };
    }

    async setLlmKeyEnabled(tenantId, adapterId, keyId, enabled, metadata = {}) {
        if (keyId === 'default') return this.setLlmEnabled(tenantId, adapterId, enabled, metadata);
        const entry = await this._entry(tenantId, adapterId);
        const key = (entry.keys ?? []).find(k => k.id === keyId);
        if (!key) throw Object.assign(new Error(`key ${keyId} not found`), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
        key.status = enabled ? 'enabled' : 'disabled';
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { keyId, status: key.status };
    }

    /**
     * Every ENABLED key of an LLM, decrypted — for TenantAwareApiKeyRepository only
     * (same rule as getLlm(): the only path that ever decrypts). An LLM disabled as a
     * whole (setLlmEnabled false — the "default" key's status is the LLM's) has no
     * usable key; the extra keys still work when "default" has no key at all.
     * @returns {Promise<{ keyId: string, apiKey: string, weight: number }[]>}
     */
    async getLlmKeys(tenantId, adapterId, metadata = {}) {
        const entry = await this._tenantRepository.getLlm(tenantId, adapterId);
        if (!entry || (typeof entry === 'object' && entry.status === 'disabled')) return [];
        const allowed = this._baseUrlOpts.allowedHosts;
        return Promise.all(this._keysOf(entry)
            .filter(k => k.status !== 'disabled' && k.apiKey)
            // A key stored before the allow-list was set (or narrowed) never sends prompts to a host now refused.
            .filter(k => !k.baseUrl || !allowed?.length || hostAllowed(new URL(k.baseUrl).hostname, allowed))
            .map(async k => ({ keyId: k.id, apiKey: await this._cipher.decrypt(k.apiKey), weight: k.weight, region: k.region ?? null, ...(k.baseUrl ? { baseUrl: k.baseUrl } : {}) })));
    }

    /**
     * How much the Tenant may use of an LLM (TenantLlmLimiter): `{ rpm, tpm, models: { model: { rpm, tpm } } }`
     * per minute, the LLM's total and per model. null (or nothing set) removes them.
     * Kept when the default key is replaced.
     * @returns {Promise<{ adapterId: string, limits: object|null }>}
     */
    async setLlmLimits(tenantId, adapterId, limits, metadata = {}) {
        const value = TenantLlmLimiter.normalize(limits);
        const entry = await this._entry(tenantId, adapterId);
        if (value) entry.limits = value;
        else delete entry.limits;
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { adapterId, limits: value };
    }

    /**
     * Region of one of the Tenant's keys for an LLM (data residency) — where that
     * key's provider account/deployment processes prompts; null clears it. "default" is
     * the key set with setLlm() (kept when that key is replaced).
     */
    async setLlmKeyRegion(tenantId, adapterId, keyId, region, metadata = {}) {
        const value = validateRegion(region);
        const entry = await this._entry(tenantId, adapterId);
        if (keyId === 'default') {
            if (!entry.apiKey) throw Object.assign(new Error('this LLM has no default key'), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
            entry.region = value;
        } else {
            const key = (entry.keys ?? []).find(k => k.id === keyId);
            if (!key) throw Object.assign(new Error(`key ${keyId} not found`), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
            key.region = value;
        }
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { keyId, region: value };
    }

    /**
     * Base URL of one of the Tenant's keys for an LLM: the provider endpoint that key belongs to
     * (a proxy, a regional or private endpoint, an OpenAI-compatible host); null = the adapter's
     * default. Only https (http for localhost). "default" is the key set with setLlm().
     */
    async setLlmKeyBaseUrl(tenantId, adapterId, keyId, baseUrl, metadata = {}) {
        const value = baseUrl === null || baseUrl === undefined || baseUrl === '' ? null : validateBaseUrl(baseUrl, this._baseUrlOpts);
        const entry = await this._entry(tenantId, adapterId);
        if (keyId === 'default') {
            if (!entry.apiKey) throw Object.assign(new Error('this LLM has no default key'), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
            if (value) entry.baseUrl = value; else delete entry.baseUrl;
        } else {
            const key = (entry.keys ?? []).find(k => k.id === keyId);
            if (!key) throw Object.assign(new Error(`key ${keyId} not found`), { httpStatus: 404, code: 'LLM_KEY_NOT_FOUND' });
            if (value) key.baseUrl = value; else delete key.baseUrl;
        }
        await this._tenantRepository.setLlm(tenantId, adapterId, entry);
        return { keyId, baseUrl: value };
    }

    /** Data residency of the Tenant: { regions } (null = the gateway default, security.residency). */
    async setResidency(tenantId, residency, metadata = {}) {
        await this._tenantRepository.setResidency(tenantId, residency ? { regions: validateRegions(residency.regions) } : null);
        return this.get(tenantId);
    }

    /**
     * Sets this Tenant's domain allow-list, used by TenantDomainResolver to
     * filter MCP/Agent/Skill/LLM listings. Not secret — stored as plain
     * strings, no cipher involved (unlike llms).
     * @param {string[]} domains
     */
    /** Network policy of the Tenant: { allowedCidrs } (null = no restriction beyond the global one). */
    async setNetwork(tenantId, network, metadata = {}) {
        await this._tenantRepository.setNetwork(tenantId, network);
        return this.get(tenantId);
    }

    /** Guardrails policy of the Tenant (a name from guardrails.policies; null = the default). */
    async setGuardrails(tenantId, policy, metadata = {}) {
        await this._tenantRepository.setGuardrails(tenantId, policy ?? null);
        return this.get(tenantId);
    }

    async setDomains(tenantId, domains, metadata = {}) {
        return this._tenantRepository.setDomains(tenantId, domains);
    }

    /**
     * Sets (or clears, with null) the Secure Data configuration version this
     * Tenant's calls use. Not secret. Callers validate the reference first —
     * SecureDataPolicyService.assignTenant() is the only one that should.
     * @param {{ configuration: string, version: string }|null} ref
     */
    async setDataProtection(tenantId, ref, metadata = {}) {
        return this._tenantRepository.setDataProtection(tenantId, ref);
    }

    /**
     * Sets (or clears, with null) the MCP tool transformation version this Tenant's users see
     * the tools through (null: no transformation). Not secret. Callers validate the reference
     * first — ToolTransformationService.assignTenant() is the only one that should.
     * @param {{ configuration: string, version: string }|null} ref
     */
    async setToolTransformation(tenantId, ref, metadata = {}) {
        return this._tenantRepository.setToolTransformation(tenantId, ref);
    }
};
