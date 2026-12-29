// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
module.exports = class ISessionRepository {
    set Connection(_) {}
    async save(session, ttl)                      { throw new Error('not implemented'); }
    async get(sessionId)                          { throw new Error('not implemented'); }
    async setLogLevel(sessionId, logLevel, ttl)   { throw new Error('not implemented'); }
    async addSubscription(sessionId, uri, ttl)    { throw new Error('not implemented'); }
    async removeSubscription(sessionId, uri, ttl) { throw new Error('not implemented'); }
    async touch(sessionId, ttl)                   { throw new Error('not implemented'); }
    async markClosed(sessionId, ttl)              { throw new Error('not implemented'); }
    async delete(sessionId)                       { throw new Error('not implemented'); }
}