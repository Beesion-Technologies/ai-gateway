// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecureDataGuard = require('./SecureDataGuard');
const SecurityPolicy = require('../helper/secureData/SecurityPolicy');
const SecurityPolicyViolationError = require('../helper/secureData/SecurityPolicyViolationError');
const PiiFilterChain = require('../../infraestructure/output/pii/PiiFilterChain');
const RegexPiiDetector = require('../../infraestructure/output/pii/RegexPiiDetector');

const guardWith = (cfg) => {
    const runtime = {
        policy: SecurityPolicy.from({ filters: [{ name: 'regex', type: 'regex' }], ...cfg }),
        filterChain: new PiiFilterChain([{ filter: new RegexPiiDetector() }]),
        surrogateGenerator: null,
    };
    return new SecureDataGuard({ policyService: { resolve: async () => runtime } });
};
const input = { input: [{ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE' }] };
const done = (extra = {}) => ({ message: null, toolCalls: [], stopReason: 'end_turn', usage: {}, latency: 0, ...extra });

/** Feeds `pieces` through a restorer and returns everything the client would see. */
async function stream(guard, session, pieces, final = done()) {
    const restorer = guard.streamRestorer(session);
    const out = [];
    for (const p of pieces) out.push(await restorer.push(p));
    const finished = await restorer.finish(final);
    out.push(finished.text);
    return { out, text: out.join(''), response: finished.response };
}

describe('SecureDataStreamRestorer', () => {
    test('a token split across pieces is held and restored whole', async () => {
        const guard = guardWith({ rules: input });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'mail ana@acme.com' }] });

        const { out, text, response } = await stream(guard, session, ['Le escribo a <EMAIL_', 'ADDRESS_1> hoy', ' mismo.']);

        expect(text).toBe('Le escribo a ana@acme.com hoy mismo.');
        expect(out.join('|')).not.toContain('<EMAIL_');
        expect(response.message).toBe(text);
    });

    test('output rules: a long single-paragraph reply still streams (sliding window)', async () => {
        const guard = guardWith({ rules: { ...input, output: [{ entity: 'API_KEY', action: 'MASK' }] } });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'mail ana@acme.com' }] });
        const words = Array.from({ length: 60 }, (_, i) => `palabra${i} `);

        const { out, text } = await stream(guard, session, [...words, 'y a <EMAIL_ADDRESS_1>.']);

        expect(text).toBe(words.join('') + 'y a ana@acme.com.');
        expect(out.slice(0, 60).filter(Boolean).length).toBeGreaterThan(30); // released along the way, not at the end
        expect(out.at(-1).length).toBeLessThan(120);                          // only the held tail is left for finish()
    });

    test('output rules: a card number written across pieces is never split by a cut', async () => {
        const guard = guardWith({ rules: { output: [{ entity: 'CREDIT_CARD', action: 'MASK' }] } });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'hola' }] });
        const filler = Array.from({ length: 30 }, (_, i) => `texto${i} `);

        const { text } = await stream(guard, session, [...filler, 'la tarjeta 4532 ', '0123 ', '4567 ', '8910 ', ...filler]);

        expect(text).toContain('la tarjeta <CREDIT_CARD>');
        expect(text).not.toMatch(/4532|8910/);
    });

    test('output rules: a secret split across pieces is masked', async () => {
        const guard = guardWith({ rules: { ...input, output: [{ entity: 'API_KEY', action: 'MASK' }] } });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'mail ana@acme.com' }] });

        const { out, text } = await stream(guard, session, ['Usá la clave sk-ant-api03-abcdefghij', 'klmnopqrstuvwxyz123\n', 'y avisale a <EMAIL_ADDRESS_1>.']);

        expect(text).toBe('Usá la clave <API_KEY>\ny avisale a ana@acme.com.');
        expect(out[0]).toBe(''); // nothing released before the line closed
    });

    test('an unterminated private key is held until it closes, never leaked line by line', async () => {
        const guard = guardWith({ rules: { output: [{ entity: 'SECRET', action: 'MASK' }] } });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'hola' }] });

        const { out, text } = await stream(guard, session, ['Clave:\n', '-----BEGIN PRIVATE KEY-----\n', 'MIIabc\n', '-----END PRIVATE KEY-----\n', 'Listo.\n']);

        expect(text).not.toContain('MIIabc');
        expect(text).toContain('<SECRET>');
        expect(out.slice(1, 4).join('')).toBe(''); // held while the block was open
    });

    test('an output BLOCK aborts the stream', async () => {
        const guard = guardWith({ rules: { output: [{ entity: 'API_KEY', action: 'BLOCK' }] } });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'hola' }] });
        const restorer = guard.streamRestorer(session);
        // Held (shorter than the window): nothing of the key is released before the BLOCK.
        expect(await restorer.push('tu clave es sk-ant-api03-abcdefghijklmnopqrstuvwxyz123\n')).toBe('');
        await expect(restorer.finish(done())).rejects.toBeInstanceOf(SecurityPolicyViolationError);

        // Mid-stream too: once the window moves past it, the BLOCK aborts the stream.
        const late = guard.streamRestorer(session);
        await expect((async () => {
            await late.push('tu clave es sk-ant-api03-abcdefghijklmnopqrstuvwxyz123 ');
            for (let i = 0; i < 30; i++) await late.push(`relleno${i} `);
        })()).rejects.toBeInstanceOf(SecurityPolicyViolationError);
    });

    test('tool call arguments are restored once complete', async () => {
        const guard = guardWith({ rules: input });
        const { session } = await guard.protect({ llm: { id: 'X' }, messages: [{ role: 'user', content: 'mail ana@acme.com' }] });
        const { response } = await stream(guard, session, [], done({ stopReason: 'tool_use', toolCalls: [{ id: 't', name: 'send', input: { to: '<EMAIL_ADDRESS_1>' } }] }));
        expect(response.toolCalls).toEqual([{ id: 't', name: 'send', input: { to: 'ana@acme.com' } }]);
        expect(response.message).toBeNull();
    });

    test('protection off → pass-through', async () => {
        const { out, response } = await stream(guardWith({ rules: input }), null, ['a <EMAIL_', 'ADDRESS_1>'], done({ message: 'a <EMAIL_ADDRESS_1>' }));
        expect(out).toEqual(['a <EMAIL_', 'ADDRESS_1>', '']);
        expect(response.message).toBe('a <EMAIL_ADDRESS_1>');
    });
});
