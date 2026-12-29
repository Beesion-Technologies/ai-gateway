// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ApiKeyHasher = require('./ApiKeyHasher');

describe('ApiKeyHasher', () => {
    test('constructor requires a secret', () => {
        expect(() => new ApiKeyHasher()).toThrow('[ApiKeyHasher] secret is required');
        expect(() => new ApiKeyHasher('')).toThrow('[ApiKeyHasher] secret is required');
    });

    test('hash is deterministic for the same input and secret', () => {
        const hasher = new ApiKeyHasher('secret');

        expect(hasher.hash('sk-user-plain')).toBe(hasher.hash('sk-user-plain'));
    });

    test('hash differs for different inputs', () => {
        const hasher = new ApiKeyHasher('secret');

        expect(hasher.hash('sk-user-a')).not.toBe(hasher.hash('sk-user-b'));
    });

    test('hash differs for the same input under a different secret', () => {
        const a = new ApiKeyHasher('secret-a');
        const b = new ApiKeyHasher('secret-b');

        expect(a.hash('sk-user-plain')).not.toBe(b.hash('sk-user-plain'));
    });

    test('hash is not the plaintext — it never returns the input unchanged', () => {
        const hasher = new ApiKeyHasher('secret');

        expect(hasher.hash('sk-user-plain')).not.toBe('sk-user-plain');
    });
});
