// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IPriceRepository = require('../../../../application/ports/persistence/IPriceRepository.js');

/** MemoryPriceRepository — in-process (tests, single-replica dev). */
module.exports = class MemoryPriceRepository extends IPriceRepository {
    constructor() {
        super();
        this._records = new Map();
    }

    async list() {
        return [...this._records.values()].map(r => structuredClone(r));
    }

    async remove(record) {
        return this._records.delete(IPriceRepository.key(record));
    }

    async insert(record) {
        const key = IPriceRepository.key(record);
        if (this._records.has(key)) return false;
        this._records.set(key, structuredClone(record));
        return true;
    }
};
