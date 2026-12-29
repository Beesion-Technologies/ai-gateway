// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AiConversationClient — conversation/exchange history surface of the
 * gateway client, carved out of A2A since it's a distinct domain from
 * task/agent orchestration (it's the same conversation data whether the
 * exchange came from an A2A task or, in the future, a direct LLM call).
 *
 * Method names here are `conversation*`/`exchange*` — the underlying RPC
 * transport still exposes them as `a2a*` (that's the wire/server-side
 * contract, unchanged), so each method below just delegates to the matching
 * `a2a*` RPC method.
 *
 * Thin delegator to the shared GatewayClientContext's RPC transport — see
 * GatewayClientContext for connect()/close()/metadata handling.
 */
module.exports = class AiConversationClient {

    /**
     * @param {import('./GatewayClientContext.js')} context
     */
    constructor(context) {
        this._ctx = context;
    }

    async createConversation(username, agentName, skill, code) { return this._ctx.rpc.a2aCreateConversation(username, agentName, skill, code); }
    async getConversation(id) { return this._ctx.rpc.a2aGetConversation(id); }
    async getConversationByCode(code) { return this._ctx.rpc.a2aGetConversationByCode(code); }
    async removeConversation(id) { return this._ctx.rpc.a2aRemoveConversation(id); }
    async searchConversations(opts = {}) { return this._ctx.rpc.a2aSearchConversations(opts); }

    async insertExchange(exchange) { return this._ctx.rpc.a2aInsertExchange(exchange); }
    async getExchange(exchangeId) { return this._ctx.rpc.a2aGetExchange(exchangeId); }
    async updateExchange(exchangeId, patch) { return this._ctx.rpc.a2aUpdateExchange(exchangeId, patch); }
    async removeExchange(exchangeId) { return this._ctx.rpc.a2aRemoveExchange(exchangeId); }
    async searchExchanges(opts = {}) { return this._ctx.rpc.a2aSearchExchanges(opts); }

    async saveExchangeTrace(entity) { return this._ctx.rpc.a2aSaveExchangeTrace(entity); }
    async getExchangeTrace(exchangeId) { return this._ctx.rpc.a2aGetExchangeTrace(exchangeId); }
    async listExchangeTracesByConversationId(conversationId) { return this._ctx.rpc.a2aListExchangeTracesByConversationId(conversationId); }
    async listExchangeTracesByTaskId(taskId) { return this._ctx.rpc.a2aListExchangeTracesByTaskId(taskId); }
    async removeExchangeTrace(exchangeId) { return this._ctx.rpc.a2aRemoveExchangeTrace(exchangeId); }
};
