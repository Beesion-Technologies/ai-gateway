// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class IApprovalRepository {
    set Connection(_) {}
    async save(approval)          { throw new Error('not implemented'); }
    async update(id, update)      { throw new Error('not implemented'); }
    async get(id)                 { throw new Error('not implemented'); }
    async getByTaskId(taskId)     { throw new Error('not implemented'); }
    async listPending(approvedBy) { throw new Error('not implemented'); }
    async delete(id)              { throw new Error('not implemented'); }
}