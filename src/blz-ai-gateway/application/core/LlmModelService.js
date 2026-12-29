// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('LlmModelService');

const LlmProvider = require('./LlmProvider.js');

function httpError(message, httpStatus, code) {
    return Object.assign(new Error(message), { httpStatus, code });
}

/**
 * LlmModelService — LLM models added, changed and removed at runtime, on top
 * of the ones each adapter declares in its card.
 *
 * The records live in ILlmModelRepository (persistence.usecases.llmModel,
 * Redis so every replica shares them); LlmProvider keeps the in-memory index
 * the OpenAI-compatible endpoint resolves models with, so a call never reads
 * the repository. That index is kept up to date by:
 *   - this replica's own changes, applied right after writing;
 *   - a notification on `channel` (IMessageProvider, optional) for the others;
 *   - as a fallback, a reload at most every `refreshMs`, triggered by use and
 *     never awaited by the call that triggers it. A failed reload keeps the
 *     last index.
 *
 * Rules: a model id belongs to a single LLM (409, suggesting the LLM id as
 * prefix), and card models can't be changed or removed through here (409).
 */
const MODEL_TYPES = ['chat', 'embedding', 'audio', 'speech', 'image', 'realtime'];

module.exports = class LlmModelService {

    /**
     * @param {object} opts
     * @param {object} opts.repository - ILlmModelRepository.
     * @param {LlmProvider} opts.llmProvider
     * @param {object|null} [opts.messageProvider=null] - IMessageProvider, to notify other replicas.
     * @param {string} [opts.channel='gw:llm:models:changed']
     * @param {number} [opts.refreshMs=30000]
     * @param {string[]|null} [opts.adminRoles=null] - Roles allowed to change models. null = any authenticated caller.
     */
    constructor({ repository, llmProvider, messageProvider = null, channel = 'gw:llm:models:changed', refreshMs = 30000, adminRoles = null, now = Date.now }) {
        this._repository = repository;
        this._llmProvider = llmProvider;
        this._messageProvider = messageProvider;
        this._channel = channel;
        this._refreshMs = refreshMs;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._now = now;
        this._checkedAt = 0;
        this._refreshing = null;
    }

    /**
     * Loads the stored models. Throws if the repository can't be read, so the
     * gateway never starts with an incomplete model catalog.
     */
    async init() {
        await this._repository.init?.();
        await this._reload();
        if (this._messageProvider) {
            try {
                await this._messageProvider.connect();
                await this._messageProvider.subscribe(this._channel, () => this.refresh());
            } catch (err) {
                log.warn(`change notifications unavailable, relying on the ${this._refreshMs / 1000}s reload: ${err.message}`);
            }
        }
        return this;
    }

    /** Starts a background reload when the index is older than refreshMs. Never waits for it. */
    touch() {
        if (this._now() - this._checkedAt >= this._refreshMs) this.refresh();
    }

    /** Re-reads the stored models; on failure keeps the last index. */
    async refresh() {
        if (!this._refreshing) {
            this._refreshing = (async () => {
                try {
                    await this._reload();
                } catch (err) {
                    log.error(`refresh failed, keeping what this replica knew: ${err.message}`);
                    this._checkedAt = this._now();
                } finally {
                    this._refreshing = null;
                }
            })();
        }
        return this._refreshing;
    }

    /**
     * Adds or changes a model of an LLM.
     * @param {string} adapterId
     * @param {string} modelId
     * @param {{ name?: string, description?: string, default?: boolean, type?: string, capabilities?: string[], regions?: string[] }} [data={}]
     * @param {object} [metadata={}] - Trusted caller metadata (origin.roles/username).
     * @returns {Promise<object>} The stored record.
     * @throws 403; 400 invalid model; 404 unknown LLM; 409 card model / model of another LLM.
     */
    async save(adapterId, modelId, data = {}, metadata = {}) {
        this._authorize(metadata);
        if (!this._llmProvider.adapters.has(adapterId)) throw httpError(`LLM "${adapterId}" not registered`, 404, 'LLM_NOT_FOUND');
        const record = this._record(adapterId, modelId, data, metadata);

        const owner = this._llmProvider.modelOwner(modelId);
        if (owner?.source === 'card' && owner.adapterId === adapterId) throw this._cardModelError(modelId, adapterId);
        if (owner && owner.adapterId !== adapterId) throw LlmProvider.duplicateModelError(modelId, owner.adapterId, adapterId);

        const stored = await this._repository.get(modelId);
        if (stored && stored.adapterId !== adapterId) throw LlmProvider.duplicateModelError(modelId, stored.adapterId, adapterId);
        if (stored) {
            await this._repository.update(record);
        } else if (!(await this._repository.insert(record))) {
            // Another replica added it in between: fine if it's the same LLM.
            const winner = await this._repository.get(modelId);
            if (winner && winner.adapterId !== adapterId) throw LlmProvider.duplicateModelError(modelId, winner.adapterId, adapterId);
            await this._repository.update(record);
        }

        await this._changed(modelId);
        return record;
    }

    /**
     * Removes a model added through save().
     * @returns {Promise<object>} The removed record.
     * @throws 403; 404 not a stored model of that LLM; 409 card model.
     */
    async delete(adapterId, modelId, metadata = {}) {
        this._authorize(metadata);
        const owner = this._llmProvider.modelOwner(modelId);
        if (owner?.source === 'card' && owner.adapterId === adapterId) throw this._cardModelError(modelId, adapterId);

        const stored = await this._repository.get(modelId);
        if (!stored || stored.adapterId !== adapterId) throw httpError(`Model "${modelId}" not found for LLM "${adapterId}"`, 404, 'LLM_MODEL_NOT_FOUND');
        await this._repository.delete(modelId);

        await this._changed(modelId);
        return stored;
    }

    async _reload() {
        this._llmProvider.setStoredModels(await this._repository.list());
        this._checkedAt = this._now();
    }

    async _changed(modelId) {
        await this._reload();
        this._messageProvider?.publish(this._channel, { modelId })
            .catch(err => log.error(`could not notify other replicas: ${err.message}`));
    }

    _record(adapterId, modelId, data, metadata) {
        if (typeof modelId !== 'string' || !modelId.trim() || modelId !== modelId.trim()) {
            throw httpError('The model id must be a non-empty string without surrounding spaces', 400, 'INVALID_LLM_MODEL');
        }
        if (data === null || typeof data !== 'object' || Array.isArray(data)) throw httpError('Expected a JSON object', 400, 'INVALID_LLM_MODEL');
        for (const field of ['name', 'description']) {
            if (data[field] !== undefined && data[field] !== null && typeof data[field] !== 'string') {
                throw httpError(`"${field}" must be a string`, 400, 'INVALID_LLM_MODEL');
            }
        }
        if (data.default !== undefined && typeof data.default !== 'boolean') throw httpError('"default" must be a boolean', 400, 'INVALID_LLM_MODEL');
        if (data.type !== undefined && !MODEL_TYPES.includes(data.type)) throw httpError(`"type" must be one of ${MODEL_TYPES.join(', ')}`, 400, 'INVALID_LLM_MODEL');
        for (const field of ['capabilities', 'regions']) {
            if (data[field] !== undefined && (!Array.isArray(data[field]) || data[field].some(v => typeof v !== 'string' || !v))) {
                throw httpError(`"${field}" must be a list of strings`, 400, 'INVALID_LLM_MODEL');
            }
        }

        const record = { id: modelId, adapterId };
        if (data.name) record.name = data.name;
        if (data.description) record.description = data.description;
        if (data.default !== undefined) record.default = data.default;
        // Any route's model can be added without a redeploy (an STT/TTS/embedding model too), with the
        // capabilities the `capabilities` stage checks. Its price: PUT /llm/providers/{id}/prices/{model}.
        if (data.type) record.type = data.type;
        if (data.capabilities) record.capabilities = data.capabilities;
        if (data.regions) record.regions = data.regions;
        record.updatedAt = new Date(this._now()).toISOString();
        record.updatedBy = metadata?.origin?.username ?? null;
        return record;
    }

    _cardModelError(modelId, adapterId) {
        return httpError(`Model "${modelId}" is declared in the card of LLM "${adapterId}": change it in the card`, 409, 'LLM_MODEL_IN_CARD');
    }

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) {
            throw httpError(`Roles "${roles}" are not allowed to change LLM models`, 403, 'LLM_MODEL_FORBIDDEN');
        }
    }
};
