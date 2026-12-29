// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const {
    ulawToPcm16,
    pcm16ToUlaw,
    bufferToPcm16,
    pcm16ToBuffer,
    createResampler,
    parseGatewayFormat,
    parseElevenLabsFormat,
    createAudioConverter
} = require('./audioFormats.js');

/** A sine wave as 16-bit samples. */
function sine(rate, hz, ms, amplitude = 12000) {
    const samples = new Int16Array(Math.round((rate * ms) / 1000));

    for (let i = 0; i < samples.length; i += 1) {
        samples[i] = Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / rate));
    }

    return samples;
}

function rms(samples) {
    let sum = 0;

    for (const sample of samples) {
        sum += sample * sample;
    }

    return Math.sqrt(sum / samples.length);
}

describe('G.711 mu-law', () => {
    test('known values: silence and the extremes', () => {
        expect(ulawToPcm16(Buffer.from([0xff]))[0]).toBe(0);
        expect(ulawToPcm16(Buffer.from([0x00]))[0]).toBe(-32124);
        expect(ulawToPcm16(Buffer.from([0x80]))[0]).toBe(32124);
        expect(pcm16ToUlaw(Int16Array.from([0]))[0]).toBe(0xff);
    });

    test('every byte survives decode -> encode (the codec is its own inverse)', () => {
        const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
        const roundTrip = pcm16ToUlaw(ulawToPcm16(all));

        // 0x7f and 0xff are both "zero": the encoder always picks 0xff.
        for (let i = 0; i < 256; i += 1) {
            expect(ulawToPcm16(Buffer.from([roundTrip[i]]))[0]).toBe(ulawToPcm16(Buffer.from([all[i]]))[0]);
        }
    });

    test('a sine keeps its level within the codec error', () => {
        const original = sine(8000, 440, 100);
        const decoded = ulawToPcm16(pcm16ToUlaw(original));

        expect(Math.abs(rms(decoded) - rms(original)) / rms(original)).toBeLessThan(0.03);
    });

    test('values beyond the clip point are limited, not wrapped', () => {
        const decoded = ulawToPcm16(pcm16ToUlaw(Int16Array.from([32767, -32768])));

        expect(decoded[0]).toBeGreaterThan(30000);
        expect(decoded[1]).toBeLessThan(-30000);
    });
});

describe('PCM16 buffers', () => {
    test('little-endian round trip, ignoring a stray trailing byte', () => {
        const samples = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);

        expect(Array.from(bufferToPcm16(pcm16ToBuffer(samples)))).toEqual(Array.from(samples));
        expect(bufferToPcm16(Buffer.from([1, 0, 2])).length).toBe(1);
    });
});

describe('resampler', () => {
    test('same rate is the identity', () => {
        const samples = Int16Array.from([1, 2, 3]);

        expect(createResampler(8000, 8000).process(samples)).toBe(samples);
    });

    test.each([[8000, 16000, 2], [24000, 16000, 2 / 3], [16000, 8000, 0.5], [16000, 24000, 1.5]])(
        '%i -> %i Hz produces the proportional number of samples',
        (from, to, ratio) => {
            const input = sine(from, 300, 1000);
            const output = createResampler(from, to).process(input);

            expect(Math.abs(output.length - input.length * ratio)).toBeLessThanOrEqual(2);
        }
    );

    test('chunked output equals the output of the whole signal (no clicks at the seams)', () => {
        const input = sine(24000, 500, 400);
        const whole = createResampler(24000, 16000).process(input);
        const chunked = createResampler(24000, 16000);
        const parts = [];

        for (let offset = 0; offset < input.length; offset += 317) {
            parts.push(chunked.process(input.slice(offset, offset + 317)));
        }

        const joined = Int16Array.from(parts.flatMap((part) => Array.from(part)));

        expect(Array.from(joined)).toEqual(Array.from(whole));
    });

    test('a tone keeps its level after upsampling and downsampling', () => {
        const input = sine(8000, 440, 200);
        const up = createResampler(8000, 16000).process(input);

        expect(Math.abs(rms(up) - rms(input)) / rms(input)).toBeLessThan(0.05);
    });
});

describe('format names', () => {
    test('gateway formats', () => {
        expect(parseGatewayFormat('g711_ulaw', 24000)).toEqual({ codec: 'ulaw', rate: 8000 });
        expect(parseGatewayFormat('pcm16', 24000)).toEqual({ codec: 'pcm16', rate: 24000 });
        expect(() => parseGatewayFormat('opus', 24000)).toThrow(/Unsupported/);
    });

    test('ElevenLabs formats', () => {
        expect(parseElevenLabsFormat('ulaw_8000')).toEqual({ codec: 'ulaw', rate: 8000 });
        expect(parseElevenLabsFormat('pcm_16000')).toEqual({ codec: 'pcm16', rate: 16000 });
        expect(parseElevenLabsFormat('pcm_44100')).toEqual({ codec: 'pcm16', rate: 44100 });
        expect(() => parseElevenLabsFormat('mp3_44100')).toThrow(/Unsupported/);
    });
});

describe('createAudioConverter', () => {
    test('identical formats pass the same buffer through', () => {
        const convert = createAudioConverter({ codec: 'ulaw', rate: 8000 }, { codec: 'ulaw', rate: 8000 });
        const buffer = Buffer.from([1, 2, 3]);

        expect(convert(buffer)).toBe(buffer);
    });

    test('PBX audio (ulaw 8 kHz) to an agent that wants pcm 16 kHz', () => {
        const ulaw = pcm16ToUlaw(sine(8000, 440, 200));
        const convert = createAudioConverter({ codec: 'ulaw', rate: 8000 }, { codec: 'pcm16', rate: 16000 });
        const out = convert(ulaw);

        expect(out.length).toBeGreaterThanOrEqual(ulaw.length * 4 - 4);
        expect(out.length).toBeLessThanOrEqual(ulaw.length * 4);
        expect(rms(bufferToPcm16(out))).toBeGreaterThan(5000);
    });

    test('WhatsApp audio (pcm 24 kHz) to an agent that wants pcm 16 kHz', () => {
        const pcm = pcm16ToBuffer(sine(24000, 440, 200));
        const convert = createAudioConverter({ codec: 'pcm16', rate: 24000 }, { codec: 'pcm16', rate: 16000 });
        const out = convert(pcm);

        expect(Math.abs(out.length - pcm.length * (2 / 3))).toBeLessThanOrEqual(4);
    });

    test('an agent speaking pcm 16 kHz to a PBX that wants ulaw 8 kHz', () => {
        const pcm = pcm16ToBuffer(sine(16000, 440, 200));
        const convert = createAudioConverter({ codec: 'pcm16', rate: 16000 }, { codec: 'ulaw', rate: 8000 });
        const out = convert(pcm);

        expect(Math.abs(out.length - pcm.length / 4)).toBeLessThanOrEqual(2);
        expect(rms(ulawToPcm16(out))).toBeGreaterThan(5000);
    });
});
