// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TokenVault = require('./TokenVault');

describe('TokenVault', () => {
    test('tokenFor numbers tokens per entity and is idempotent per value', () => {
        const vault = new TokenVault();
        expect(vault.tokenFor('EMAIL_ADDRESS', 'a@x.com')).toBe('<EMAIL_ADDRESS_1>');
        expect(vault.tokenFor('EMAIL_ADDRESS', 'b@x.com')).toBe('<EMAIL_ADDRESS_2>');
        expect(vault.tokenFor('IP_ADDRESS', '10.0.0.1')).toBe('<IP_ADDRESS_1>');
        expect(vault.tokenFor('EMAIL_ADDRESS', 'a@x.com')).toBe('<EMAIL_ADDRESS_1>');
        expect(vault.dirty).toBe(true);
    });

    test('surrogateFor is idempotent and never reuses a surrogate or one present in the text', () => {
        const vault = new TokenVault();
        const candidates = ['Ana Gómez', 'Ana Gómez', 'Luis Paz', 'Eva Sol'];
        const gen = (attempt) => candidates[attempt];
        expect(vault.surrogateFor('PERSON', 'Juan Pérez', gen)).toBe('Ana Gómez');
        expect(vault.surrogateFor('PERSON', 'Juan Pérez', () => 'Other')).toBe('Ana Gómez');
        // 'Ana Gómez' already taken → next candidate; 'Luis Paz' is in the text → next.
        expect(vault.surrogateFor('PERSON', 'Pedro Ruiz', gen, 'hablar con Luis Paz')).toBe('Eva Sol');
    });

    test('surrogateFor falls back to a token when no unique candidate exists', () => {
        const vault = new TokenVault();
        vault.surrogateFor('PERSON', 'A B', () => 'X Y');
        expect(vault.surrogateFor('PERSON', 'C D', () => 'X Y')).toBe('<PERSON_1>');
    });

    test('rehydrate restores tokens and surrogates in one pass, longest first, on word boundaries', () => {
        const vault = new TokenVault();
        vault.tokenFor('EMAIL_ADDRESS', 'carlos@empresa.com');
        vault.surrogateFor('PERSON', 'Juan Pérez', () => 'Martín Gómez');
        vault.addPart('Martín', 'Juan');
        vault.addPart('Gómez', 'Pérez');

        expect(vault.rehydrate('Escribo a <EMAIL_ADDRESS_1> por Martín Gómez. Hola Martín, Martínez no.'))
            .toBe('Escribo a carlos@empresa.com por Juan Pérez. Hola Juan, Martínez no.');
        expect(vault.rehydrate('Hola Martín', { matchParts: false })).toBe('Hola Martín');
    });

    test('an ambiguous name part is never restored', () => {
        const vault = new TokenVault();
        vault.addPart('Martín', 'Juan');
        vault.addPart('Martín', 'Pedro');
        expect(vault.rehydrate('Hola Martín')).toBe('Hola Martín');
    });

    test('rehydrate does not interpret $ patterns in real values', () => {
        const vault = new TokenVault();
        vault.tokenFor('SECRET', 'pa$&word');
        expect(vault.rehydrate('x <SECRET_1> y')).toBe('x pa$&word y');
    });

    test('serialize / restore round-trips the full state', () => {
        const vault = new TokenVault();
        vault.tokenFor('EMAIL_ADDRESS', 'a@x.com');
        vault.surrogateFor('PERSON', 'Juan Pérez', () => 'Martín Gómez');
        vault.addPart('Martín', 'Juan');

        const restored = new TokenVault({}, JSON.parse(JSON.stringify(vault.serialize())));
        expect(restored.dirty).toBe(false);
        expect(restored.tokenFor('EMAIL_ADDRESS', 'a@x.com')).toBe('<EMAIL_ADDRESS_1>');
        expect(restored.tokenFor('EMAIL_ADDRESS', 'b@x.com')).toBe('<EMAIL_ADDRESS_2>');
        expect(restored.rehydrate('Hola Martín')).toBe('Hola Juan');
    });
});
