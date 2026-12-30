// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ITraceRepository = require('../../../../application/ports/persistence/ITraceRepository.js');

/**
 * MemoryTraceRepository — in-memory implementation of ITraceRepository.
 * TTL is ignored. Suitable for dev and unit tests.
 */
class MemoryTraceRepository extends ITraceRepository {

    constructor() { super(); this._store = new Map(); }
    set Connection(_) {}

    async add(taskId, type, data) {
        if (!taskId) return;
        if (!this._store.has(taskId)) {
            this._store.set(taskId, []);
            if (this._store.size > 5000) this._store.delete(this._store.keys().next().value); // the oldest task
        }
        this._store.get(taskId).push({ type, data, timestamp: new Date().toISOString() });
    }

    async get(taskId)    { return this._store.get(taskId) ?? []; }
    async expire()       { /* no-op */ }
    async delete(taskId) { this._store.delete(taskId); }
}

module.exports = MemoryTraceRepository;
