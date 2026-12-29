// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const BlzBase = require('@beesionllc/commons').BlzBase;
const KeySelector = require('../../../../application/core/routing/KeySelector.js');
const { filterKeys, unsatisfiable } = require('../../../../application/core/residency/Residency.js');

/**
 * ApiKeyRepository — in-memory API key store.
 *
 * No interface needed — this is a simple lookup helper, not a swappable
 * persistence adapter. In production it could read from a secrets manager
 * or encrypted Redis.
 */
class ApiKeyRepository {

    /**
     * @param {object} store - { "Claude": "sk-...", "OpenAI": "..." }
     */
    constructor(store = {}, { keySelector = new KeySelector() } = {}) {
        this._store = store;
        this._keys = new Map();      // adapterId → [{ keyId, apiKey, weight }] (several aiCredentials entries)
        this._selector = keySelector;
    }

    /**
     * @param {string} username  - e.g. 'user1', 'agent-system'
     * @param {string} adapterId - e.g. 'Claude', 'OpenAI', 'Gemini'
     * @returns {string} apiKey
     */
    getApiKey(username, adapterId) {
        const apiKey = this._store[`${adapterId}`];
        if (apiKey) return BlzBase.resolveEnvVars(apiKey);
        throw new Error(`No API key found for adapter "${adapterId}" and user "${username}"`);
    }

    setApiKey(username, adapterId, apiKey) {
        this._store[`${adapterId}`] = apiKey;
    }

    /**
     * Adds one more key for an adapter (aiCredentials may list the same `agent`
     * several times: load balancing). The first one is also the legacy
     * getApiKey() answer.
     */
    addApiKey(adapterId, apiKey, { keyId, weight = 1, region = null, baseUrl = null } = {}) {
        const keys = this._keys.get(adapterId) ?? [];
        keys.push({ keyId: keyId ?? (keys.length ? `key-${keys.length + 1}` : 'default'), apiKey, weight, region, ...(baseUrl ? { baseUrl } : {}) });
        this._keys.set(adapterId, keys);
        if (!this._store[`${adapterId}`]) this._store[`${adapterId}`] = apiKey;
    }

    /**
     * The key a call uses, chosen among the adapter's keys (KeySelector: weighted,
     * skipping the ones cooling down). With `regions` (data residency) only keys
     * whose aiCredentials `region` is one of them (409 RESIDENCY_UNSATISFIABLE otherwise).
     * @returns {Promise<{ keyId, apiKey, keyRef, region }>}
     */
    async getApiKeyEntry(username, adapterId, { regions = null } = {}) {
        const all = this._keys.get(adapterId) ?? [];
        const keys = filterKeys(all, regions, adapterId).map(k => ({ ...k, apiKey: BlzBase.resolveEnvVars(k.apiKey) }));
        if (keys.length) return this._selector.pick(keys);
        // Only a legacy key (setApiKey) is left: its region is unknown.
        if (regions) throw unsatisfiable(`no API key of LLM "${adapterId}" is in an allowed region (${regions.join(', ')})`, { adapterId, regions });
        const apiKey = this.getApiKey(username, adapterId);
        return { keyId: 'default', apiKey, keyRef: KeySelector.keyRef(apiKey), region: null };
    }

    /** Outcome of a call made with a key (429 / 401-403 → cooldown). */
    reportKeyResult(keyRef, err) {
        this._selector.report(keyRef, err);
    }

    /** API keys of this replica cooling down after a 429/401 (GET /admin/resilience). */
    keyCooldowns() {
        return this._selector?.status?.() ?? [];
    }
}

module.exports = ApiKeyRepository;
