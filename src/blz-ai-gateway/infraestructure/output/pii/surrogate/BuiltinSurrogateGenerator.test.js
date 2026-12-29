// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const BuiltinSurrogateGenerator = require('./BuiltinSurrogateGenerator');
const v = require('../validators');
const es = require('./dictionaries/es-AR.json');
const pt = require('./dictionaries/pt-BR.json');
const en = require('./dictionaries/en-US.json');

describe('BuiltinSurrogateGenerator', () => {
    const g = new BuiltinSurrogateGenerator({ secret: 'test-secret' });
    const gen = (entity, original, ctx = {}) => g.generate(entity, original, { scopeId: 'task-1', ...ctx });

    test('is deterministic per scope and differs across scopes', () => {
        expect(gen('PERSON', 'Juan Pérez')).toBe(gen('PERSON', 'Juan Pérez'));
        expect(gen('PERSON', 'Juan Pérez', { scopeId: 'task-2' })).not.toBe(gen('PERSON', 'Juan Pérez'));
        expect(gen('PERSON', 'Juan Pérez', { attempt: 1 })).not.toBe(gen('PERSON', 'Juan Pérez'));
    });

    test('PERSON: same word count, never reuses an original word, dictionary per locale (caso de prueba 20)', () => {
        const s = gen('PERSON', 'Juan Pérez', { locale: 'es-AR' });
        const [first, last] = s.split(' ');
        expect(es.firstNames).toContain(first);
        expect(es.lastNames).toContain(last);
        expect(s).not.toMatch(/Juan|Pérez/);

        expect(pt.firstNames).toContain(gen('PERSON', 'João da Silva', { locale: 'pt-BR' }).split(' ')[0]);
        expect(gen('PERSON', 'João da Silva', { locale: 'pt-BR' }).split(' ')).toHaveLength(3);
        expect(en.firstNames).toContain(gen('PERSON', 'John Smith', { locale: 'en-US' }).split(' ')[0]);
    });

    test('EMAIL_ADDRESS: reserved domain, reusing the surrogate of the person it belongs to', () => {
        const email = gen('EMAIL_ADDRESS', 'juan.perez@acme.com', { persons: [{ real: 'Juan Pérez', substitute: 'Martín Gómez' }] });
        expect(email).toMatch(/^martin\.gomez@example\.(com|org|net)$/);
        expect(gen('EMAIL_ADDRESS', 'ventas@acme.com')).toMatch(/^[a-z]+\.[a-z]+@example\.(com|org|net)$/);
    });

    test('PHONE_NUMBER: keeps format, country and area code', () => {
        expect(gen('PHONE_NUMBER', '11 4567-8901')).toMatch(/^11 \d{4}-\d{4}$/);
        expect(gen('PHONE_NUMBER', '+55 (11) 98765-4321')).toMatch(/^\+55 \(11\) \d{5}-\d{4}$/);
    });

    test('IP_ADDRESS: documentation ranges only', () => {
        expect(gen('IP_ADDRESS', '192.168.1.50')).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
        expect(gen('IP_ADDRESS', 'fe80::1')).toMatch(/^2001:db8::/);
    });

    test.each([
        ['CREDIT_CARD', '4532 0123 4567 8910', v.luhn, /^\d{4} \d{4} \d{4} \d{4}$/],
        ['IBAN', 'ES91 2100 0418 4502 0005 1332', v.iban, /^ES\d{2}( \d{4}){5}$/],
        ['GOV_ID', '20-12345678-6', v.cuitCuil, /^20-\d{8}-\d$/],
        ['GOV_ID', '529.982.247-25', v.cpf, /^\d{3}\.\d{3}\.\d{3}-\d{2}$/],
        ['GOV_ID', '11.222.333/0001-81', v.cnpj, /^\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}$/],
        ['GOV_ID', '123456789', v.nifPt, /^1\d{8}$/],
        ['GOV_ID', '12345678Z', v.dniEs, /^\d{8}[A-Z]$/],
        ['GOV_ID', 'X1234567L', v.nieEs, /^X\d{7}[A-Z]$/],
        ['GOV_ID', '123-45-6789', v.ssnUs, /^\d{3}-\d{2}-\d{4}$/],
    ])('%s %s → same format, valid check digit, different value', (entity, original, validate, shape) => {
        const s = gen(entity, original);
        expect(s).not.toBe(original);
        expect(s).toMatch(shape);
        expect(validate(s)).toBe(true);
    });

    test('does not support API_KEY / SECRET / custom entities', () => {
        expect(g.supports('API_KEY')).toBe(false);
        expect(g.supports('SECRET')).toBe(false);
        expect(g.supports('EMPLOYEE_ID')).toBe(false);
        expect(g.supports('PERSON')).toBe(true);
    });
});
