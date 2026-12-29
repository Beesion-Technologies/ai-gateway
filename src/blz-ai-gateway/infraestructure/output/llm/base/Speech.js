// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Speech helpers shared by the adapters that implement text-to-speech:
 *
 *   speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal })
 *     → { buffer: Buffer, contentType: string, usage?: { inputTokens?, outputTokens?, characters? } }
 *
 * One return type for every provider (ai-gateway returned a different shape per provider).
 */
const CONTENT_TYPES = {
    mp3: 'audio/mpeg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/L16',
};
const FORMATS = Object.keys(CONTENT_TYPES);

/** Raw PCM (signed 16-bit little-endian) → a WAV file. */
function pcmToWav(pcm, { sampleRate = 24000, channels = 1, bitsPerSample = 16 } = {}) {
    const header = Buffer.alloc(44);
    const byteRate = sampleRate * channels * bitsPerSample / 8;
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(channels * bitsPerSample / 8, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

/** POST {baseURL}/audio/speech with the OpenAI SDK (OpenAI, Azure-less OpenAI-compatible servers: Kokoro, vLLM…). */
async function openAiCompatibleSpeak({ apiKey, baseURL, headers, model, input, voice, responseFormat, speed, instructions, signal }) {
    const OpenAI = require('openai');
    const client = new OpenAI({ apiKey: apiKey || 'dummy', ...(baseURL ? { baseURL } : {}), ...(headers ? { defaultHeaders: headers } : {}), maxRetries: 0 });
    const format = responseFormat || 'mp3';
    const params = { model, input, voice: voice || 'alloy', response_format: format };
    if (Number.isFinite(speed)) params.speed = speed;
    if (instructions) params.instructions = instructions;
    const response = await client.audio.speech.create(params, { signal });
    const buffer = Buffer.from(await response.arrayBuffer());
    return { buffer, contentType: response.headers?.get?.('content-type') || CONTENT_TYPES[format] || 'application/octet-stream', usage: { characters: input.length } };
}

module.exports = { CONTENT_TYPES, FORMATS, pcmToWav, openAiCompatibleSpeak };
