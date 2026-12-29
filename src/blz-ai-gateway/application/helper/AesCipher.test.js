// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AesCipher = require('./AesCipher');
const ApiKeyHasher = require('./ApiKeyHasher');
const BlzCryptography = require('@blazedpath/commons').BlzCryptography;
const { derive, PURPOSES } = require('./KeyDerivation');

describe('AesCipher (AES-256-GCM, v2)', () => {
    const c = new AesCipher('s3cret');

    test('round trip, random IV, versioned format', () => {
        const a = c.encrypt('sk-ant-123');
        const b = c.encrypt('sk-ant-123');
        expect(a.startsWith('v2:')).toBe(true);
        expect(a).not.toBe(b);
        expect(c.decrypt(a)).toBe('sk-ant-123');
        expect(c.decrypt(c.encrypt(''))).toBe('');
        expect(c.decrypt(c.encrypt('ñandú ✓'))).toBe('ñandú ✓');
    });

    test('still reads legacy CryptoJS values and flags them for migration', () => {
        const legacy = BlzCryptography.encrypt('old-key', 's3cret', 'AES');
        expect(c.decrypt(legacy)).toBe('old-key');
        expect(c.needsMigration(legacy)).toBe(true);
        expect(c.needsMigration(c.encrypt('x'))).toBe(false);
    });

    test('tampered value or another secret fails authentication', () => {
        const v = c.encrypt('secret-value');
        const raw = Buffer.from(v.slice(3), 'base64');
        raw[raw.length - 1] ^= 1;
        expect(() => c.decrypt('v2:' + raw.toString('base64'))).toThrow(/authentication/);
        expect(() => new AesCipher('other').decrypt(v)).toThrow(/authentication/);
        expect(() => c.decrypt('v2:AAAA')).toThrow(/malformed/);
    });

    test('format legacy keeps writing the old format (rolling upgrade)', () => {
        const l = new AesCipher('s3cret', { format: 'legacy' });
        const v = l.encrypt('k');
        expect(v.startsWith('v2:')).toBe(false);
        expect(BlzCryptography.decrypt(v, 's3cret', 'AES')).toBe('k');
        expect(l.needsMigration(v)).toBe(false);
        expect(() => new AesCipher('s', { format: 'x' })).toThrow();
    });
});

describe('KeyDerivation', () => {
    test('one key per purpose, deterministic', () => {
        const e = derive('m', PURPOSES.ENCRYPTION);
        expect(e).toHaveLength(32);
        expect(derive('m', PURPOSES.ENCRYPTION).equals(e)).toBe(true);
        expect(derive('m', PURPOSES.API_KEY_HMAC).equals(e)).toBe(false);
        expect(derive('n', PURPOSES.ENCRYPTION).equals(e)).toBe(false);
    });
});

describe('ApiKeyHasher', () => {
    test('new hashes use the derived HMAC key; legacy ones remain candidates', () => {
        const h = new ApiKeyHasher('s3cret');
        const hash = h.hash('bzk_abc');
        expect(hash).toMatch(/^h2:[0-9a-f]{64}$/);
        expect(h.hash('bzk_abc')).toBe(hash);
        const legacy = BlzCryptography.encrypt('bzk_abc', 's3cret', 'HMAC-SHA256');
        expect(h.candidates('bzk_abc')).toEqual([hash, legacy]);
    });

    test('format legacy writes the old hash first', () => {
        const h = new ApiKeyHasher('s3cret', { format: 'legacy' });
        expect(h.hash('k')).toBe(BlzCryptography.encrypt('k', 's3cret', 'HMAC-SHA256'));
        expect(h.candidates('k')[1]).toMatch(/^h2:/);
    });
});
