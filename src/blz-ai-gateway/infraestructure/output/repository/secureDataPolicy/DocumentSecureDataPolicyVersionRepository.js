// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISecureDataPolicyVersionRepository = require('../../../../application/ports/persistence/ISecureDataPolicyVersionRepository.js');
const DocumentStore = require('./DocumentStore.js');

/**
 * ISecureDataPolicyVersionRepository over an IDocumentRepository. Keyed by
 * `configuration@version`, so a version can only exist once: insert() is the
 * store's insert-only write (atomic on Mongo, with the unique index on name),
 * so two simultaneous publications of the same number → one gets 409.
 */
module.exports = class DocumentSecureDataPolicyVersionRepository extends ISecureDataPolicyVersionRepository {

    /**
     * @param {object} documentRepository - IDocumentRepository.
     * @param {{ field?: string, codePrefix?: string }} [opts] - For other versioned configurations
     *   (MCP tool transformations: `document`, `TOOL_TRANSFORMATION`).
     */
    constructor(documentRepository, { field = 'policy', codePrefix = 'SECURE_DATA' } = {}) {
        super();
        this._store = new DocumentStore(documentRepository, 'DocumentSecureDataPolicyVersionRepository');
        this._field = field;
        this._codePrefix = codePrefix;
    }

    async init() {
        await this._store.init('DocumentSecureDataPolicyVersionRepository');
    }

    async list(configuration) {
        return (await this._store._all(configuration)).map(d => this._record(d));
    }

    async get(configuration, version) {
        const doc = await this._store._documents.get(`${configuration}@${version}`);
        return doc ? this._record(doc) : null;
    }

    async insert(record) {
        try {
            await this._store._insert(...this._document(record));
        } catch (err) {
            if (!err.duplicate) throw err;
            throw Object.assign(new Error(`Version ${record.configuration}@${record.version} already exists`), { httpStatus: 409, code: `${this._codePrefix}_VERSION_CONFLICT` });
        }
    }

    async update(configuration, version, patch) {
        const current = await this.get(configuration, version);
        if (!current) throw Object.assign(new Error(`Version ${configuration}@${version} not found`), { httpStatus: 404, code: `${this._codePrefix}_VERSION_NOT_FOUND` });
        const next = { ...current };
        if (patch.status !== undefined) next.status = patch.status;
        if (patch.selfTest !== undefined) next.selfTest = patch.selfTest;
        await this._write(next);
    }

    _write(record) {
        return this._store._save(...this._document(record));
    }

    _document({ configuration, version, notes = null, status = 'published', publishedAt, publishedBy = null, selfTest = null, ...rest }) {
        return [`${configuration}@${version}`, configuration, {
            configuration, version, [this._field]: DocumentStore.json(rest[this._field]), notes, status, publishedAt, publishedBy, selfTest: DocumentStore.json(selfTest),
        }];
    }

    _record(doc) {
        return {
            configuration: doc.configuration, version: doc.version, [this._field]: DocumentStore.parse(doc[this._field]), notes: doc.notes ?? null,
            status: doc.status ?? 'published', publishedAt: doc.publishedAt, publishedBy: doc.publishedBy ?? null, selfTest: DocumentStore.parse(doc.selfTest),
        };
    }
};
