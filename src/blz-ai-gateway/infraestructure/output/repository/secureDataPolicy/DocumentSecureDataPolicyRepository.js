// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../../application/helper/Log.js').get('DocumentSecureDataPolicyRepository');

const ISecureDataPolicyRepository = require('../../../../application/ports/persistence/ISecureDataPolicyRepository.js');

// The default assignment (configuration@version for calls without a Tenant).
const DEFAULT = 'secure-data-policy:default';
// The single policy stored before configurations/versions existed — only read by the migration.
const LEGACY = 'secure-data-policy:global';

/**
 * DocumentSecureDataPolicyRepository — ISecureDataPolicyRepository over any
 * name-keyed IDocumentRepository (MongoDbDocumentRepository /
 * MemoryDocumentRepository), in its own collection so the policy document
 * never shows up in connection/tool listings.
 *
 * Holds the default assignment; the legacy single policy is only read (by
 * the migration, getLegacy()).
 */
module.exports = class DocumentSecureDataPolicyRepository extends ISecureDataPolicyRepository {

    /** @param {import('../../../../application/ports/persistence/IDocumentRepository')} documentRepository */
    constructor(documentRepository) {
        super();
        if (!documentRepository) throw new Error('[DocumentSecureDataPolicyRepository] documentRepository is required');
        this._documents = documentRepository;
    }

    async init() {
        try {
            await this._documents.ensureUniqueName?.();
        } catch (err) {
            log.warn(`could not ensure a unique index on name: ${err.message}`);
        }
    }

    async get() {
        const doc = await this._documents.get(DEFAULT);
        if (!doc) return null;
        return { configuration: doc.configuration, version: doc.version, enabled: doc.enabled !== false, updatedAt: doc.updatedAt, updatedBy: doc.updatedBy ?? null };
    }

    async save({ configuration, version, enabled = true, updatedAt, updatedBy = null }) {
        await this._documents.save({ name: DEFAULT, configuration, version, enabled, updatedAt, updatedBy });
    }

    async remove() {
        await this._documents.remove(DEFAULT);
    }

    async getLegacy() {
        const doc = await this._documents.get(LEGACY);
        if (!doc?.policy) return null;
        return { policy: JSON.parse(doc.policy), version: doc.version, updatedAt: doc.updatedAt, updatedBy: doc.updatedBy ?? null };
    }
};
