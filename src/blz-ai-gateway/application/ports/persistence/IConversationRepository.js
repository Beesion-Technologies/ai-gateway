// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class IConversationRepository {
    set Connection(_) {}
    async create(username, agentId, promptTypeId, code) { throw new Error('not implemented'); }
    async get(id)                                       { throw new Error('not implemented'); }
    async getByCode(code)                               { throw new Error('not implemented'); }
    async list(filter)                                  { throw new Error('not implemented'); }
    async touchLastModified(id, lastModifiedAt)         { throw new Error('not implemented'); }
    async removeConversation(id, removedBy)             { throw new Error('not implemented'); }
    /** Physical delete (privacy erasure), unlike removeConversation's soft delete. */
    async purge(id)                                     { throw new Error('not implemented'); }
    async searchConversations(filter)                    { throw new Error('not implemented'); }
}
