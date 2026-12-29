// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { OpenAiRequestError } = require('./OpenAiEmbeddings.js');
const { FORMATS } = require('../../../output/llm/base/Speech.js');

/**
 * OpenAiSpeech — OpenAI Audio Speech wire format ⇄ AiGateway.llmSpeak()
 * (POST {prefix}/v1/audio/speech). Pure functions, no I/O.
 *
 * Supported: model, input (≤ 4096 chars), voice, response_format (mp3 | opus | aac | flac | wav | pcm),
 * speed (0.25–4), instructions. Anything else → 400. The reply is the audio itself
 * (binary, Content-Type of the format). `input` and `instructions` go through Secure Data and
 * guardrails like any text.
 */
const KNOWN = new Set(['model', 'input', 'voice', 'response_format', 'speed', 'instructions', 'stream_format']);
const MAX_INPUT = 4096;

const bad = (message, param, code = 'invalid_value') => new OpenAiRequestError(message, param, code);

module.exports = {
    MAX_INPUT,

    /** @returns {{ model: string, request: object }} */
    toSpeechRequest(body) {
        if (!body || typeof body !== 'object') throw bad('The request body must be a JSON object.', null, 'invalid_request');
        for (const key of Object.keys(body)) {
            if (!KNOWN.has(key)) throw bad(`Unrecognized request argument supplied: ${key}`, key, 'unsupported_parameter');
        }
        if (body.stream_format !== undefined && body.stream_format !== 'audio') throw bad("stream_format 'sse' is not supported by this gateway", 'stream_format', 'unsupported_parameter');
        if (typeof body.model !== 'string' || !body.model) throw bad('you must provide a model parameter', 'model', 'missing_model');
        if (typeof body.input !== 'string' || !body.input.trim()) throw bad('input must be a non-empty string', 'input');
        if (body.input.length > MAX_INPUT) throw bad(`input must be at most ${MAX_INPUT} characters`, 'input');
        if (body.voice !== undefined && (typeof body.voice !== 'string' || !body.voice)) throw bad('voice must be a string', 'voice');
        if (body.response_format !== undefined && !FORMATS.includes(body.response_format)) throw bad(`response_format must be one of ${FORMATS.join(', ')}`, 'response_format');
        if (body.speed !== undefined && !(typeof body.speed === 'number' && body.speed >= 0.25 && body.speed <= 4)) throw bad('speed must be a number between 0.25 and 4', 'speed');
        if (body.instructions !== undefined && typeof body.instructions !== 'string') throw bad('instructions must be a string', 'instructions');
        const request = { llm: { model: body.model }, input: body.input };
        if (body.voice) request.voice = body.voice;
        if (body.response_format) request.responseFormat = body.response_format;
        if (body.speed !== undefined) request.speed = body.speed;
        if (body.instructions) request.instructions = body.instructions;
        return { model: body.model, request };
    },
};
