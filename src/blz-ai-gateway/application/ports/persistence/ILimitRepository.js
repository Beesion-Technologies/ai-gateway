// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ILimitRepository — FinOps limits (budgets/quotas) editable at runtime
 * (persistence.usecases.finopsLimit). Records are Limit.normalize() output plus
 * { updatedAt, updatedBy }.
 */
module.exports = class ILimitRepository {
    set Connection(_) {}
    async init() {}
    /** @returns {Promise<object[]>} */
    async list() { throw new Error('not implemented'); }
    /** @returns {Promise<object|null>} */
    async get(id) { throw new Error('not implemented'); }
    /** Insert or replace by id. */
    async save(limit) { throw new Error('not implemented'); }
    /** @returns {Promise<boolean>} whether it existed */
    async delete(id) { throw new Error('not implemented'); }
};
