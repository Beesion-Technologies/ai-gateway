// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ConversationService — application service for conversation management.
 *
 * Orchestrates an IConversationRepository (conversations) and an
 * IExchangeRepository (exchanges) — split into independently configurable
 * persistence usecases — and exposes conversation and exchange operations
 * to AiGateway. Receives metadata on every method for authorization and
 * audit purposes — each implementation decides what to do with it.
 *
 * Cross-collection concerns (propagating an exchange's lastModifiedAt up to
 * its parent conversation, cascading a conversation removal down to its
 * non-removed exchanges) live here rather than in either repository, since
 * the two repositories may be configured with different adapters/prefixes.
 */
module.exports = class ConversationService {

    /**
     * @param {object} conversationRepository - IConversationRepository implementation.
     * @param {object} exchangeRepository     - IExchangeRepository implementation.
     */
    constructor(conversationRepository, exchangeRepository) {
        this._conversationRepository = conversationRepository;
        this._exchangeRepository     = exchangeRepository;
    }

    set Connection(connection) {
        this._conversationRepository.Connection = connection;
        this._exchangeRepository.Connection     = connection;
    }

    // ─── Conversations ────────────────────────────────────────────────────────

    async create(username, agentId, promptTypeId, code, metadata = {}) {
        return this._conversationRepository.create(username, agentId, promptTypeId, code);
    }

    async get(id, metadata = {}) {
        const conversation = await this._conversationRepository.get(id);
        conversation.exchanges = await this._exchangeRepository.listByConversation(id);
        return conversation;
    }

    async getByCode(code, metadata = {}) {
        const conversation = await this._conversationRepository.getByCode(code);
        if (!conversation) return null;
        conversation.exchanges = await this._exchangeRepository.listByConversation(conversation.id);
        return conversation;
    }

    async list(filter = {}, metadata = {}) {
        return this._conversationRepository.list(filter);
    }

    // ─── Exchanges ────────────────────────────────────────────────────────────

    async insertExchange(entity, metadata = {}) {
        const exchange = await this._exchangeRepository.insert(entity);
        if (exchange.conversationId) {
            await this._conversationRepository.touchLastModified(exchange.conversationId, exchange.lastModifiedAt);
        }
        return exchange;
    }

    async getExchange(id, metadata = {}) {
        return this._exchangeRepository.get(id);
    }

    async updateExchange(id, patch, metadata = {}) {
        const exchange = await this._exchangeRepository.update(id, patch);
        if (exchange?.conversationId) {
            await this._conversationRepository.touchLastModified(exchange.conversationId, exchange.lastModifiedAt);
        }
        return exchange;
    }

    async listExchangesByConversation(conversationId, metadata = {}) {
        return this._exchangeRepository.listByConversation(conversationId);
    }

    async removeExchange(exchangeId, metadata = {}) {
        const removedBy = metadata?.origin?.username ?? null;
        const exchange = await this._exchangeRepository.remove(exchangeId, removedBy);
        if (exchange.conversationId) {
            await this._conversationRepository.touchLastModified(exchange.conversationId, exchange.lastModifiedAt);
        }
        return exchange;
    }

    async removeConversation(id, metadata = {}) {
        const removedBy = metadata?.origin?.username ?? null;
        const conversation = await this._conversationRepository.removeConversation(id, removedBy);
        await this._exchangeRepository.removeAllByConversation(id, removedBy, conversation.removedAt);
        conversation.exchanges = await this._exchangeRepository.listByConversation(id);
        return conversation;
    }

    async searchConversations(filter = {}, metadata = {}) {
        const result = await this._conversationRepository.searchConversations(filter);
        return { conversations: result.items, total: result.total, limit: result.limit, offset: result.offset };
    }

    async searchExchanges(filter = {}, metadata = {}) {
        const result = await this._exchangeRepository.search(filter);
        return { exchanges: result.items, total: result.total, limit: result.limit, offset: result.offset };
    }
};
