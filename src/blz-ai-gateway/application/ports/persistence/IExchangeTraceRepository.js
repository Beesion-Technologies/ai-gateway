// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class IExchangeTraceRepository {
    set Connection(_) {}
    async save(entity)                             { throw new Error('not implemented'); }
    async get(exchangeId)                          { throw new Error('not implemented'); }
    async listByConversationId(conversationId)     { throw new Error('not implemented'); }
    async listByTaskId(taskId)                     { throw new Error('not implemented'); }
    async remove(exchangeId)                       { throw new Error('not implemented'); }
}
