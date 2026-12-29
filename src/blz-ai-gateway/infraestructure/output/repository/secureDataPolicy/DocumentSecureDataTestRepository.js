// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISecureDataTestRepository = require('../../../../application/ports/persistence/ISecureDataTestRepository.js');
const DocumentStore = require('./DocumentStore.js');

/** ISecureDataTestRepository over an IDocumentRepository, keyed by `configuration#id`. */
module.exports = class DocumentSecureDataTestRepository extends ISecureDataTestRepository {

    constructor(documentRepository) {
        super();
        this._store = new DocumentStore(documentRepository, 'DocumentSecureDataTestRepository');
    }

    async init() {
        await this._store.init('DocumentSecureDataTestRepository');
    }

    async list(configuration) {
        return (await this._store._all(configuration)).map(d => this._test(d));
    }

    async get(configuration, id) {
        const doc = await this._store._documents.get(`${configuration}#${id}`);
        return doc ? this._test(doc) : null;
    }

    async save(test) {
        await this._store._save(`${test.configuration}#${test.id}`, test.configuration, { configuration: test.configuration, testId: test.id, test: DocumentStore.json(test) });
    }

    async remove(configuration, id) {
        await this._store._documents.remove(`${configuration}#${id}`);
    }

    _test(doc) {
        return DocumentStore.parse(doc.test);
    }
};
