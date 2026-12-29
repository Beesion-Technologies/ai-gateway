// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ILimitRepository = require('../../../../application/ports/persistence/ILimitRepository.js');

/** MemoryLimitRepository — in-process (tests, or limits that only come from config). */
module.exports = class MemoryLimitRepository extends ILimitRepository {
    constructor() {
        super();
        this._limits = new Map();
    }

    async list() { return [...this._limits.values()].map(l => structuredClone(l)); }

    async get(id) { return this._limits.has(id) ? structuredClone(this._limits.get(id)) : null; }

    async save(limit) { this._limits.set(limit.id, structuredClone(limit)); }

    async delete(id) { return this._limits.delete(id); }
};
