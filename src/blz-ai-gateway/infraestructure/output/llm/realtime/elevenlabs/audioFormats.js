// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Audio formats of the realtime path and the conversions between them.
 *
 * AI Voice Gateway declares what it sends and expects as AI Gateway formats
 * ('g711_ulaw' for the PBX, 'pcm16' for WhatsApp); an ElevenLabs agent has its
 * own input and output format, configured in the dashboard and reported in
 * the conversation metadata ('ulaw_8000', 'pcm_16000', ...). They do not
 * have to match: the adapter converts, so the agents can be used as they are.
 *
 * Voice audio only: G.711 mu-law and 16-bit little-endian PCM, with linear
 * resampling that keeps its state between chunks (the audio arrives in small
 * pieces and a restart at every piece would click).
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

const ULAW_DECODE_TABLE = new Int16Array(256);

for (let byte = 0; byte < 256; byte += 1) {
    const inverted = ~byte & 0xff;
    const sign = inverted & 0x80;
    const exponent = (inverted >> 4) & 0x07;
    const mantissa = inverted & 0x0f;
    const magnitude = (((mantissa << 3) + MULAW_BIAS) << exponent) - MULAW_BIAS;

    ULAW_DECODE_TABLE[byte] = sign ? -magnitude : magnitude;
}

function linearToUlawByte(sample) {
    let value = sample;
    const sign = (value >> 8) & 0x80;

    if (sign) {
        value = -value;
    }

    if (value > MULAW_CLIP) {
        value = MULAW_CLIP;
    }

    value += MULAW_BIAS;

    let exponent = 7;

    for (let mask = 0x4000; (value & mask) === 0 && exponent > 0; mask >>= 1) {
        exponent -= 1;
    }

    const mantissa = (value >> (exponent + 3)) & 0x0f;

    return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function ulawToPcm16(buffer) {
    const samples = new Int16Array(buffer.length);

    for (let i = 0; i < buffer.length; i += 1) {
        samples[i] = ULAW_DECODE_TABLE[buffer[i]];
    }

    return samples;
}

function pcm16ToUlaw(samples) {
    const bytes = Buffer.alloc(samples.length);

    for (let i = 0; i < samples.length; i += 1) {
        bytes[i] = linearToUlawByte(samples[i]);
    }

    return bytes;
}

function bufferToPcm16(buffer) {
    const usable = buffer.length - (buffer.length % 2);
    const samples = new Int16Array(usable / 2);

    for (let i = 0; i < samples.length; i += 1) {
        samples[i] = buffer.readInt16LE(i * 2);
    }

    return samples;
}

function pcm16ToBuffer(samples) {
    const buffer = Buffer.alloc(samples.length * 2);

    for (let i = 0; i < samples.length; i += 1) {
        buffer.writeInt16LE(samples[i], i * 2);
    }

    return buffer;
}

/**
 * Linear-interpolation resampler that carries its position and last sample
 * from one chunk to the next.
 */
function createResampler(fromRate, toRate) {
    if (fromRate === toRate) {
        return { process: (samples) => samples };
    }

    const step = fromRate / toRate;
    let position = 0;
    let previous = 0;

    return {
        process(samples) {
            const length = samples.length;
            const output = [];

            while (position < length) {
                const index = Math.floor(position);

                if (index + 1 >= length) {
                    break;
                }

                const fraction = position - index;
                const a = index < 0 ? previous : samples[index];
                const b = samples[index + 1];

                output.push(Math.round(a + (b - a) * fraction));
                position += step;
            }

            if (length > 0) {
                position -= length;
                previous = samples[length - 1];
            }

            return Int16Array.from(output);
        }
    };
}

/**
 * AI Gateway format name ('g711_ulaw', 'pcm16') -> { codec, rate }.
 * pcm16 has no rate of its own: it is the one of the realtime path.
 */
function parseGatewayFormat(format, pcmRate) {
    const name = String(format || '').toLowerCase();

    if (name === 'g711_ulaw' || name === 'ulaw' || name === 'pcmu') {
        return { codec: 'ulaw', rate: 8000 };
    }

    if (name === 'pcm16' || name === 'pcm') {
        return { codec: 'pcm16', rate: pcmRate };
    }

    throw new Error(`Unsupported audio format for the ElevenLabs adapter: ${format}`);
}

/**
 * ElevenLabs format name ('ulaw_8000', 'pcm_16000') -> { codec, rate }.
 */
function parseElevenLabsFormat(format) {
    const match = /^(ulaw|pcm)_(\d{4,5})$/.exec(String(format || '').toLowerCase());

    if (!match) {
        throw new Error(`Unsupported ElevenLabs audio format: ${format}`);
    }

    return { codec: match[1] === 'ulaw' ? 'ulaw' : 'pcm16', rate: Number(match[2]) };
}

/**
 * Returns a function that converts a Buffer of audio from one format to the
 * other, chunk after chunk. Identity when both formats are the same.
 */
function createAudioConverter(from, to) {
    if (from.codec === to.codec && from.rate === to.rate) {
        return (buffer) => buffer;
    }

    const resampler = createResampler(from.rate, to.rate);

    return (buffer) => {
        const pcm = from.codec === 'ulaw' ? ulawToPcm16(buffer) : bufferToPcm16(buffer);
        const resampled = resampler.process(pcm);

        return to.codec === 'ulaw' ? pcm16ToUlaw(resampled) : pcm16ToBuffer(resampled);
    };
}

module.exports = {
    ulawToPcm16,
    pcm16ToUlaw,
    bufferToPcm16,
    pcm16ToBuffer,
    createResampler,
    parseGatewayFormat,
    parseElevenLabsFormat,
    createAudioConverter
};
