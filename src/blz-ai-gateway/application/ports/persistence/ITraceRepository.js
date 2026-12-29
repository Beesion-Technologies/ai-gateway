// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class ITraceRepository {
    set Connection(_) {}
    async add(taskId, type, data) { throw new Error('not implemented'); }
    async get(taskId)             { throw new Error('not implemented'); }
    async expire(taskId, ttl)     { throw new Error('not implemented'); }
    async delete(taskId)          { throw new Error('not implemented'); }
}