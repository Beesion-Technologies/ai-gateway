// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * OpenAiEmbeddings — OpenAI Embeddings wire format ⇄ AiGateway.llmEmbed()
 * (POST {prefix}/v1/embeddings). Pure functions, no I/O.
 *
 * Supported: model (required), input (string or list of strings),
 * encoding_format (float | base64), dimensions, user (ignored, like OpenAI's
 * own abuse-monitoring field). Token-array inputs are rejected (400) — the
 * gateway can't tokenize for every provider — never silently converted.
 */
const MAX_INPUTS = 2048; // OpenAI's own limit per request

class OpenAiRequestError extends Error {
    constructor(message, param = null, code = null) {
        super(message);
        this.name = 'OpenAiRequestError';
        this.httpStatus = 400;
        this.param = param;
        this.code = code;
    }
}

const KNOWN = new Set(['model', 'input', 'encoding_format', 'dimensions', 'user']);

module.exports = {
    /** @returns {{ model: string, encodingFormat: 'float'|'base64', request: { llm: {}, input: string[], dimensions? } }} */
    toEmbedRequest(body) {
        if (!body || typeof body !== 'object') throw new OpenAiRequestError('The request body must be a JSON object.');
        for (const key of Object.keys(body)) {
            if (!KNOWN.has(key)) throw new OpenAiRequestError(`Unrecognized request argument supplied: ${key}`, key, 'unsupported_parameter');
        }
        if (typeof body.model !== 'string' || !body.model) throw new OpenAiRequestError('you must provide a model parameter', 'model', 'missing_model');
        const input = typeof body.input === 'string' ? [body.input] : body.input;
        if (!Array.isArray(input) || !input.length) throw new OpenAiRequestError('input must be a non-empty string or array of strings', 'input', 'invalid_input');
        if (input.some(i => typeof i !== 'string')) throw new OpenAiRequestError('token arrays are not supported by this gateway: send the input as text', 'input', 'unsupported_input');
        if (input.some(i => i.length === 0)) throw new OpenAiRequestError('input strings must not be empty', 'input', 'invalid_input');
        if (input.length > MAX_INPUTS) throw new OpenAiRequestError(`at most ${MAX_INPUTS} inputs per request`, 'input', 'invalid_input');
        const encodingFormat = body.encoding_format ?? 'float';
        if (!['float', 'base64'].includes(encodingFormat)) throw new OpenAiRequestError("encoding_format must be 'float' or 'base64'", 'encoding_format', 'invalid_value');
        if (body.dimensions !== undefined && (!Number.isInteger(body.dimensions) || body.dimensions < 1)) {
            throw new OpenAiRequestError('dimensions must be a positive integer', 'dimensions', 'invalid_value');
        }
        return {
            model: body.model,
            encodingFormat,
            request: { llm: { model: body.model }, input, ...(body.dimensions ? { dimensions: body.dimensions } : {}) },
        };
    },

    /** Gateway result → OpenAI response. base64 = little-endian float32, as OpenAI encodes it. */
    toResponse(result, model, encodingFormat = 'float') {
        const data = [...result.data].sort((a, b) => a.index - b.index).map(d => ({
            object: 'embedding',
            index: d.index,
            embedding: encodingFormat === 'base64' ? Buffer.from(new Float32Array(d.embedding).buffer).toString('base64') : d.embedding,
        }));
        const tokens = result.usage?.inputTokens ?? 0;
        return { object: 'list', data, model, usage: { prompt_tokens: tokens, total_tokens: tokens } };
    },
};

module.exports.OpenAiRequestError = OpenAiRequestError;
