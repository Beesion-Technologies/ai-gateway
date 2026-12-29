// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const jsonSchema = require('jsonschema');

/**
 * StructuredOutputValidator — checks a reply against the request's
 * `responseFormat` (structured outputs) so LlmCallPipeline can ask the model
 * again when it doesn't comply.
 *
 *   structuredOutputs:
 *     validate: true        # off unless true
 *     retries: 1            # extra provider calls with the validation errors as feedback (0–5)
 *     onFailure: error      # error (default): 502 STRUCTURED_OUTPUT_INVALID | return: hand back the last reply
 *
 * `json_schema` → the reply must be JSON valid against `json_schema.schema`;
 * `json_object` → the reply must be a JSON object. A reply that calls tools
 * instead of answering is not checked (the answer comes in a later turn).
 */
const MAX_RETRIES = 5;
const MAX_ERRORS = 10;

module.exports = class StructuredOutputValidator {

    /** @returns {StructuredOutputValidator|null} null when validation is off. Throws on invalid config. */
    static from(cfg) {
        if (!cfg || cfg.validate !== true) return null;
        const retries = cfg.retries ?? 1;
        if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) throw new Error(`[structuredOutputs] retries must be an integer between 0 and ${MAX_RETRIES}`);
        const onFailure = cfg.onFailure ?? 'error';
        if (!['error', 'return'].includes(onFailure)) throw new Error('[structuredOutputs] onFailure must be error or return');
        return new StructuredOutputValidator({ retries, onFailure });
    }

    constructor({ retries = 1, onFailure = 'error' } = {}) {
        this.retries = retries;
        this.onFailure = onFailure;
    }

    /** Whether a request asks for structured output this validator can check. */
    applies(request) {
        const t = request?.responseFormat?.type;
        return t === 'json_object' || (t === 'json_schema' && typeof request.responseFormat.json_schema?.schema === 'object');
    }

    /**
     * @param {object} responseFormat - request.responseFormat
     * @param {object} response       - normalized provider response
     * @returns {{ valid: boolean, errors: string[], message?: string }} `message`: the reply
     *   without a ```json fence around it, when it had one (what the client must receive).
     */
    check(responseFormat, response) {
        if (response?.toolCalls?.length) return { valid: true, errors: [] };
        const text = typeof response?.message === 'string' ? response.message.trim() : '';
        if (!text) return { valid: false, errors: ['the reply is empty: a JSON value was expected'] };
        const json = StructuredOutputValidator._unfence(text);
        const unfenced = json !== text ? { message: json } : {};
        let value;
        try {
            value = JSON.parse(json);
        } catch (err) {
            return { valid: false, errors: [`the reply is not valid JSON (${err.message})`] };
        }
        if (responseFormat.type === 'json_object') {
            return value !== null && typeof value === 'object' && !Array.isArray(value)
                ? { valid: true, errors: [], ...unfenced }
                : { valid: false, errors: ['the reply must be a JSON object'] };
        }
        const result = jsonSchema.validate(value, responseFormat.json_schema.schema);
        if (result.valid) return { valid: true, errors: [], ...unfenced };
        return { valid: false, errors: result.errors.slice(0, MAX_ERRORS).map(e => `${e.property.replace(/^instance/, '$')}: ${e.message}`) };
    }

    /** The user message asking the model to answer again. */
    feedback(responseFormat, errors) {
        const what = responseFormat.type === 'json_schema'
            ? `JSON that matches the schema "${responseFormat.json_schema.name ?? 'response'}"`
            : 'a JSON object';
        return `Your previous reply was not ${what}:\n${errors.map(e => `- ${e}`).join('\n')}\nReply again with only ${what}, no other text.`;
    }

    /** A model that wraps its JSON in a ```json fence is not wrong about the JSON itself. @private */
    static _unfence(text) {
        const m = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(text);
        return m ? m[1] : text;
    }
};
