// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { OpenAiRequestError } = require('./OpenAiEmbeddings.js');

/**
 * OpenAiImages — OpenAI Images Generations wire format ⇄ AiGateway.llmGenerateImage()
 * (POST {prefix}/v1/images/generations). Pure functions, no I/O.
 *
 * Supported: model (required), prompt (required), n (1–10), size, quality, style,
 * response_format (url | b64_json), user (ignored). Anything else → 400.
 * The prompt goes through Secure Data like any text input.
 */
const KNOWN = new Set(['model', 'prompt', 'n', 'size', 'quality', 'style', 'response_format', 'user']);

const bad = (message, param, code = 'invalid_value') => new OpenAiRequestError(message, param, code);

module.exports = {
    /** @returns {{ model: string, request: object }} */
    toImageRequest(body) {
        if (!body || typeof body !== 'object') throw bad('The request body must be a JSON object.', null, 'invalid_request');
        for (const key of Object.keys(body)) {
            if (!KNOWN.has(key)) throw bad(`Unrecognized request argument supplied: ${key}`, key, 'unsupported_parameter');
        }
        if (typeof body.model !== 'string' || !body.model) throw bad('you must provide a model parameter', 'model', 'missing_model');
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw bad('prompt must be a non-empty string', 'prompt', 'invalid_prompt');
        if (body.n !== undefined && !(Number.isInteger(body.n) && body.n >= 1 && body.n <= 10)) throw bad('n must be an integer between 1 and 10', 'n');
        if (body.response_format !== undefined && !['url', 'b64_json'].includes(body.response_format)) {
            throw bad("response_format must be 'url' or 'b64_json'", 'response_format');
        }
        for (const key of ['size', 'quality', 'style']) {
            if (body[key] !== undefined && typeof body[key] !== 'string') throw bad(`${key} must be a string`, key);
        }
        const request = { llm: { model: body.model }, prompt: body.prompt };
        if (body.n !== undefined) request.n = body.n;
        if (body.size) request.size = body.size;
        if (body.quality) request.quality = body.quality;
        if (body.style) request.style = body.style;
        if (body.response_format) request.responseFormat = body.response_format;
        return { model: body.model, request };
    },

    /** Gateway result → OpenAI images response. */
    toResponse(result) {
        const data = result.data.map(d => {
            const item = d.b64_json ? { b64_json: d.b64_json } : { url: d.url };
            if (d.revised_prompt) item.revised_prompt = d.revised_prompt;
            return item;
        });
        const out = { created: Math.floor(Date.now() / 1000), data };
        if (result.usage?.inputTokens || result.usage?.outputTokens) {
            out.usage = { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens, total_tokens: result.usage.inputTokens + result.usage.outputTokens };
        }
        return out;
    },
};
