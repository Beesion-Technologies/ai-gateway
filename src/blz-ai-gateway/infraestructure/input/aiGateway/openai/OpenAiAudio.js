// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { OpenAiRequestError } = require('./OpenAiEmbeddings.js');

/**
 * OpenAiAudio — OpenAI Audio Transcriptions wire format (multipart) ⇄ the
 * gateway's llmCall() (POST {prefix}/v1/audio/transcriptions). Pure functions.
 *
 * The audio becomes a `file` block of a user message — the contract every
 * WhisperCompatibleAdapter already reads — and `prompt` a text block of the same
 * message, so Secure Data protects it like any other text; the transcript comes
 * back as `message`, so output rules apply to it too.
 *
 * Supported: file, model (required), language, prompt, temperature,
 * response_format json | text. verbose_json/srt/vtt (segments and timestamps the
 * gateway can't protect), timestamp_granularities, stream and anything else → 400.
 */
const MAX_BYTES = 25 * 1024 * 1024; // OpenAI's own limit
const KNOWN = new Set(['file', 'model', 'language', 'prompt', 'temperature', 'response_format']);

const bad = (message, param, code = 'invalid_value') => new OpenAiRequestError(message, param, code);

const AUDIO_EXT = {
    flac: 'audio/flac', m4a: 'audio/mp4', mp3: 'audio/mpeg', mp4: 'audio/mp4', mpeg: 'audio/mpeg', mpga: 'audio/mpeg',
    oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm',
};

/** Audio container from its first bytes → extension, or null. */
function sniffAudio(b) {
    if (!Buffer.isBuffer(b) || b.length < 12) return null;
    const ascii = (from, to) => b.toString('ascii', from, to);
    if (ascii(0, 4) === 'OggS') return 'ogg';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
    if (ascii(0, 4) === 'fLaC') return 'flac';
    if (ascii(4, 8) === 'ftyp') return 'm4a';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
    if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'mp3';
    return null;
}

module.exports = {
    MAX_BYTES,

    /**
     * @param {object} payload - Hapi multipart payload, `output: 'annotated'`:
     *   files as { filename, headers, payload: Buffer }, fields as strings.
     * @returns {{ model: string, responseFormat: 'json'|'text', request: object }}
     */
    toTranscriptionRequest(payload) {
        if (!payload || typeof payload !== 'object') throw bad('The request must be multipart/form-data', null, 'invalid_request');
        for (const key of Object.keys(payload)) {
            if (!KNOWN.has(key)) throw bad(`Unrecognized request argument supplied: ${key}`, key, 'unsupported_parameter');
        }
        const model = typeof payload.model === 'string' ? payload.model.trim() : '';
        if (!model) throw bad('you must provide a model parameter', 'model', 'missing_model');
        const file = payload.file;
        if (!file || !Buffer.isBuffer(file.payload) || !file.payload.length) throw bad('file is required (an audio file)', 'file', 'missing_file');
        if (file.payload.length > MAX_BYTES) throw bad(`file is larger than ${MAX_BYTES} bytes`, 'file');
        const responseFormat = payload.response_format ?? 'json';
        if (!['json', 'text'].includes(responseFormat)) {
            throw bad(`response_format "${responseFormat}" is not supported by this gateway (json or text)`, 'response_format', 'unsupported_parameter');
        }
        const audio = {};
        if (payload.language !== undefined) audio.language = String(payload.language);
        if (payload.temperature !== undefined) {
            const t = Number(payload.temperature);
            if (!Number.isFinite(t) || t < 0 || t > 1) throw bad('temperature must be a number between 0 and 1', 'temperature');
            audio.temperature = t;
        }
        const { filename, mediaType } = module.exports.audioFile(file.payload, file.filename, file.headers?.['content-type']);
        const content = [{ type: 'file', file: { filename, file_data: `data:${mediaType};base64,${file.payload.toString('base64')}` } }];
        if (typeof payload.prompt === 'string' && payload.prompt) content.push({ type: 'text', text: payload.prompt });
        return { model, responseFormat, request: { llm: { model }, messages: [{ role: 'user', content }], audio } };
    },

    /**
     * A filename with an extension the providers accept and a real media type. OpenAI decides the
     * format by the extension (a `blob` or `audio` name → 400) and Gemini by the media type
     * (`application/octet-stream` → 400): both are taken from the content (magic bytes) when the
     * client's are missing or generic — WhatsApp voice notes arrive as OGG/Opus without either.
     */
    audioFile(buffer, filename, declared) {
        const sniffed = sniffAudio(buffer);
        const name = String(filename || 'audio');
        const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
        const byExt = ext && AUDIO_EXT[ext] ? ext : null;
        const type = String(declared ?? '').split(';')[0].trim().toLowerCase();
        const generic = !type || type === 'application/octet-stream' || type === 'binary/octet-stream';
        const chosenExt = byExt ?? sniffed ?? 'webm';
        return {
            filename: byExt ? name : `${name.replace(/\.[^.]*$/, '') || 'audio'}.${chosenExt}`,
            mediaType: generic ? AUDIO_EXT[sniffed ?? chosenExt] : type,
        };
    },

    /** json → { text, usage? } (usage when the duration is known); text → the transcript itself. */
    toResponse(response, responseFormat) {
        const text = response.message ?? '';
        if (responseFormat === 'text') return text;
        const seconds = response.usage?.audioDurationSeconds;
        return Number.isFinite(seconds) ? { text, usage: { type: 'duration', seconds: Math.ceil(seconds) } } : { text };
    },
};
