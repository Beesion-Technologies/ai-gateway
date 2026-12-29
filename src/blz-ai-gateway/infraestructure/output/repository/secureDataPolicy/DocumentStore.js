// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../../application/helper/Log.js').get('DocumentStore');

/**
 * DocumentStore — shared plumbing for the Secure Data repositories built on a
 * name-keyed IDocumentRepository (MongoDbDocumentRepository /
 * MemoryDocumentRepository): every document is tagged with
 * `annotations.connection = <group>` (a configuration name, or a fixed
 * marker), so list({ connection }) returns one group and nothing ever leaks
 * into another collection's listings.
 *
 * Structured fields (policies, test expectations, self-test results) are
 * stored as JSON strings: Mongo field names can't hold every character a
 * policy may legitimately use, and they are only ever read back whole.
 */
module.exports = class DocumentStore {

    /** @param {import('../../../../application/ports/persistence/IDocumentRepository')} documents */
    constructor(documents, owner) {
        if (!documents) throw new Error(`[${owner}] documentRepository is required`);
        this._documents = documents;
    }

    /** Unique `name` in the store, so concurrent upserts from several replicas can't duplicate a document. */
    async init(owner) {
        try {
            await this._documents.ensureUniqueName?.();
        } catch (err) {
            log.warn(`${owner}: could not ensure a unique index on name: ${err.message}`, { owner });
        }
    }

    async _all(group) {
        const out = [];
        let cursor = null;
        do {
            const page = await this._documents.list({ connection: group, cursor });
            out.push(...page.records);
            cursor = page.nextCursor;
        } while (cursor);
        return out;
    }

    _save(name, group, fields) {
        return this._documents.save({ name, ...fields, annotations: { connection: group, enabled: true } });
    }

    _insert(name, group, fields) {
        return this._documents.insert({ name, ...fields, annotations: { connection: group, enabled: true } });
    }

    static json(value) {
        return value === undefined || value === null ? null : JSON.stringify(value);
    }

    static parse(value) {
        return value === undefined || value === null ? null : JSON.parse(value);
    }
};
