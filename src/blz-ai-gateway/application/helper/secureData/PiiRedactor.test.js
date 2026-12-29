// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const PiiRedactor = require('./PiiRedactor');
const SpanResolver = require('./SpanResolver');
const TokenVault = require('./TokenVault');

const hit = (text, value, entity, action, score = 0.9) => {
    const start = text.indexOf(value);
    return { entity, start, end: start + value.length, score, rule: { action } };
};

describe('SpanResolver', () => {
    test('merges overlapping hits into their union, keeping the longest member', () => {
        const text = 'mail juan.perez@acme.com ok';
        const resolved = SpanResolver.resolve([hit(text, 'juan', 'PERSON', 'REPLACE', 0.99), hit(text, 'juan.perez@acme.com', 'EMAIL_ADDRESS', 'ANONYMIZE', 0.8)]);
        expect(resolved).toHaveLength(1);
        expect(resolved[0]).toMatchObject({ entity: 'EMAIL_ADDRESS', start: 5, end: 24 });
    });

    test('partially overlapping hits merge so no part of the value stays visible', () => {
        const resolved = SpanResolver.resolve([
            { entity: 'A', start: 0, end: 10, score: 0.9 },
            { entity: 'B', start: 5, end: 20, score: 0.9 },
        ]);
        expect(resolved).toEqual([expect.objectContaining({ entity: 'B', start: 0, end: 20 })]);
    });

    test('keeps disjoint hits sorted by start', () => {
        const resolved = SpanResolver.resolve([{ entity: 'B', start: 10, end: 12, score: 1 }, { entity: 'A', start: 0, end: 2, score: 1 }]);
        expect(resolved.map(h => h.entity)).toEqual(['A', 'B']);
    });
});

describe('PiiRedactor', () => {
    test('applies MASK / ANONYMIZE per hit (caso de prueba 1)', () => {
        const text = 'Por favor envía un reporte a carlos@empresa.com y a la IP 192.168.1.50';
        const out = PiiRedactor.apply(text, [
            hit(text, 'carlos@empresa.com', 'EMAIL_ADDRESS', 'ANONYMIZE'),
            hit(text, '192.168.1.50', 'IP_ADDRESS', 'ANONYMIZE'),
        ], { vault: new TokenVault() });
        expect(out).toBe('Por favor envía un reporte a <EMAIL_ADDRESS_1> y a la IP <IP_ADDRESS_1>');
    });

    test('MASK is irreversible and keeps no vault entry', () => {
        const vault = new TokenVault();
        const text = 'DNI 12.345.678';
        expect(PiiRedactor.apply(text, [hit(text, '12.345.678', 'GOV_ID', 'MASK')], { vault })).toBe('DNI <GOV_ID>');
        expect(vault.size).toBe(0);
    });

    test('REPLACE computes PERSON first so the email can reuse the person surrogate, and registers name parts', () => {
        const vault = new TokenVault();
        const generator = {
            supports: () => true,
            generate: jest.fn((entity, original, { persons }) => entity === 'PERSON'
                ? 'Martín Gómez'
                : `${persons[0].substitute.toLowerCase().replace(' ', '.')}@example.com`),
        };
        const text = 'Escribile a Juan Pérez (juan.perez@acme.com)';
        const out = PiiRedactor.apply(text, [
            hit(text, 'juan.perez@acme.com', 'EMAIL_ADDRESS', 'REPLACE'),
            hit(text, 'Juan Pérez', 'PERSON', 'REPLACE'),
        ], { vault, surrogateGenerator: generator, scopeId: 't1', locale: 'es-AR' });

        expect(out).toBe('Escribile a Martín Gómez (martín.gómez@example.com)');
        expect(vault.rehydrate('Hola Martín')).toBe('Hola Juan');
    });

    test('REPLACE falls back to a token when the generator does not support the entity', () => {
        const text = 'cuenta EMP-123456';
        const out = PiiRedactor.apply(text, [hit(text, 'EMP-123456', 'EMPLOYEE_ID', 'REPLACE')],
            { vault: new TokenVault(), surrogateGenerator: { supports: () => false } });
        expect(out).toBe('cuenta <EMPLOYEE_ID_1>');
    });
});
