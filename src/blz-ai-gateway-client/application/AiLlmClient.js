// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AiLlmClient — LLM surface of the gateway client.
 *
 * Thin delegator to the shared GatewayClientContext's RPC transport — see
 * GatewayClientContext for connect()/close()/metadata handling.
 */
module.exports = class AiLlmClient {

    /**
     * @param {import('./GatewayClientContext.js')} context
     */
    constructor(context) {
        this._ctx = context;
    }

    async llmCall(request) { return this._ctx.rpc.llmCall(request); }
};
