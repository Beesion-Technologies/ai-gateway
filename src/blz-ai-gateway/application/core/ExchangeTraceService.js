// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ExchangeTraceService — application service for exchange trace management.
 *
 * Wraps an IExchangeTraceRepository and exposes it to AiGateway. Receives
 * metadata on every method for authorization and audit purposes — each
 * implementation decides what to do with it.
 */
module.exports = class ExchangeTraceService {

    /**
     * @param {object} exchangeTraceRepository - IExchangeTraceRepository implementation.
     */
    constructor(exchangeTraceRepository) {
        this._exchangeTraceRepository = exchangeTraceRepository;
    }

    set Connection(connection) { this._exchangeTraceRepository.Connection = connection; }

    async save(entity, metadata = {}) {
        return this._exchangeTraceRepository.save(entity);
    }

    async get(exchangeId, metadata = {}) {
        return this._exchangeTraceRepository.get(exchangeId);
    }

    async listByConversationId(conversationId, metadata = {}) {
        return this._exchangeTraceRepository.listByConversationId(conversationId);
    }

    async listByTaskId(taskId, metadata = {}) {
        return this._exchangeTraceRepository.listByTaskId(taskId);
    }

    async remove(exchangeId, metadata = {}) {
        return this._exchangeTraceRepository.remove(exchangeId);
    }
};
