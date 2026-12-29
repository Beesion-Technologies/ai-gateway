// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class IExchangeRepository {
    set Connection(_) {}
    async insert(entity)                                                  { throw new Error('not implemented'); }
    async get(id)                                                         { throw new Error('not implemented'); }
    async update(id, patch)                                               { throw new Error('not implemented'); }
    async remove(id, removedBy)                                           { throw new Error('not implemented'); }
    async listByConversation(conversationId)                             { throw new Error('not implemented'); }
    async removeAllByConversation(conversationId, removedBy, removedAt)  { throw new Error('not implemented'); }
    /** Physical delete of every exchange of a conversation (privacy erasure). @returns {Promise<number>} */
    async purgeByConversation(conversationId)                            { throw new Error('not implemented'); }
    async search(filter)                                                  { throw new Error('not implemented'); }
}
