// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const OpenAi = require('./OpenAiChatCompletions.js');
const OpenAiEmbeddings = require('./OpenAiEmbeddings.js');

/**
 * Runs one line of a batch the way the live endpoint would — same request
 * mapping, model resolution and AiGateway call (route `openai.batch`) — and returns
 * what the endpoint would have answered: { statusCode, body, headers }. Never throws.
 *
 * @param {object} aiGateway - llmResolveModel / llmCall / llmEmbed
 * @returns {(endpoint: string, body: object, metadata: object) => Promise<{ statusCode, body, headers }>}
 */
module.exports = function createBatchExecutor(aiGateway) {
    const resolve = async (model, metadata, type) => {
        const target = await aiGateway.llmResolveModel(model, metadata);
        if ((target.type ?? 'chat') !== type) {
            throw Object.assign(new Error(`The model \`${model}\` is not a ${type} model`), { httpStatus: 404, code: 'model_not_found' });
        }
        return target;
    };
    return async function execute(endpoint, body, metadata) {
        try {
            if (endpoint === '/v1/chat/completions') {
                const mapped = OpenAi.toLlmRequest(body);
                const target = await resolve(mapped.model, metadata, 'chat');
                mapped.request.llm = { ...mapped.request.llm, id: target.adapterId, model: target.providerModel };
                const response = await aiGateway.llmCall(mapped.request, metadata, { route: 'openai.batch' });
                return { statusCode: 200, body: OpenAi.completion(response, OpenAi.context(mapped.model)), headers: {} };
            }
            if (endpoint === '/v1/embeddings') {
                const mapped = OpenAiEmbeddings.toEmbedRequest(body);
                const target = await resolve(mapped.model, metadata, 'embedding');
                mapped.request.llm = { id: target.adapterId, model: target.providerModel };
                const result = await aiGateway.llmEmbed(mapped.request, metadata, { route: 'openai.batch' });
                return { statusCode: 200, body: OpenAiEmbeddings.toResponse(result, mapped.model, mapped.encodingFormat), headers: {} };
            }
            return { statusCode: 400, body: { error: { message: `unsupported batch endpoint ${endpoint}`, type: 'invalid_request_error', param: null, code: null } }, headers: {} };
        } catch (err) {
            const { status, body: errorBody, headers } = OpenAi.error(err);
            return { statusCode: status, body: errorBody, headers };
        }
    };
};
