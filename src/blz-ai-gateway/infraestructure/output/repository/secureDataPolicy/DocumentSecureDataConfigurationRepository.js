// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISecureDataConfigurationRepository = require('../../../../application/ports/persistence/ISecureDataConfigurationRepository.js');
const DocumentStore = require('./DocumentStore.js');

const CONFIGURATIONS = '__configurations__';
const DRAFTS = '__drafts__';

/**
 * ISecureDataConfigurationRepository over an IDocumentRepository (configurations and their drafts).
 * Also the store of any other VersionedConfigurationService (e.g. MCP tool transformations):
 * `field` names the draft's content (`policy` for Secure Data, `document` for tool transformations).
 */
module.exports = class DocumentSecureDataConfigurationRepository extends ISecureDataConfigurationRepository {

    /**
     * @param {object} documentRepository - IDocumentRepository.
     * @param {{ field?: string }} [opts]
     */
    constructor(documentRepository, { field = 'policy' } = {}) {
        super();
        this._store = new DocumentStore(documentRepository, 'DocumentSecureDataConfigurationRepository');
        this._field = field;
    }

    async init() {
        await this._store.init('DocumentSecureDataConfigurationRepository');
    }

    async list() {
        return (await this._store._all(CONFIGURATIONS)).map(d => this._configuration(d)).sort((a, b) => a.name.localeCompare(b.name));
    }

    async get(name) {
        const doc = await this._store._documents.get(`configuration:${name}`);
        return doc ? this._configuration(doc) : null;
    }

    async save({ name, description = null, createdAt, createdBy = null }) {
        await this._store._save(`configuration:${name}`, CONFIGURATIONS, { configuration: name, description, createdAt, createdBy });
    }

    async remove(name) {
        await this._store._documents.remove(`configuration:${name}`);
        await this.removeDraft(name);
    }

    async getDraft(name) {
        const doc = await this._store._documents.get(`draft:${name}`);
        if (!doc) return null;
        return { configuration: doc.configuration, [this._field]: DocumentStore.parse(doc[this._field]), baseVersion: doc.baseVersion ?? null, updatedAt: doc.updatedAt, updatedBy: doc.updatedBy ?? null };
    }

    async saveDraft({ configuration, baseVersion = null, updatedAt, updatedBy = null, ...rest }) {
        await this._store._save(`draft:${configuration}`, DRAFTS, { configuration, [this._field]: DocumentStore.json(rest[this._field]), baseVersion, updatedAt, updatedBy });
    }

    async removeDraft(name) {
        await this._store._documents.remove(`draft:${name}`);
    }

    _configuration(doc) {
        return { name: doc.configuration, description: doc.description ?? null, createdAt: doc.createdAt, createdBy: doc.createdBy ?? null };
    }
};
