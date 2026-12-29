// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const RegexPiiDetector = require('./RegexPiiDetector');
const v = require('./validators');

const found = async (text, detector = new RegexPiiDetector()) =>
    (await detector.analyze(text)).map(d => [d.entity, text.slice(d.start, d.end)]);

describe('validators', () => {
    test.each([
        ['luhn', '4532 0123 4567 8910', true], ['luhn', '4532 0123 4567 8911', false],
        ['iban', 'ES91 2100 0418 4502 0005 1332', true], ['iban', 'ES91 2100 0418 4502 0005 1333', false],
        ['cuitCuil', '20-12345678-6', true], ['cuitCuil', '20-12345678-5', false],
        ['cpf', '529.982.247-25', true], ['cpf', '529.982.247-26', false], ['cpf', '111.111.111-11', false],
        ['cnpj', '11.222.333/0001-81', true], ['cnpj', '11.222.333/0001-82', false],
        ['nifPt', '123456789', true], ['nifPt', '123456780', false],
        ['dniEs', '12345678Z', true], ['dniEs', '12345678A', false],
        ['nieEs', 'X1234567L', true], ['nieEs', 'X1234567A', false],
        ['ssnUs', '123-45-6789', true], ['ssnUs', '666-45-6789', false],
    ])('%s(%s) → %s', (fn, value, expected) => {
        expect(v[fn](value)).toBe(expected);
    });
});

describe('RegexPiiDetector', () => {
    test('email and IP (caso de prueba 1)', async () => {
        expect(await found('Por favor envía un reporte a carlos@empresa.com y a la IP 192.168.1.50')).toEqual([
            ['EMAIL_ADDRESS', 'carlos@empresa.com'], ['IP_ADDRESS', '192.168.1.50'],
        ]);
    });

    test('IP at the end of a sentence is detected, but not inside a longer dotted number', async () => {
        expect(await found('El acceso lo hago desde la IP 10.20.30.40.')).toContainEqual(['IP_ADDRESS', '10.20.30.40']);
        expect((await found('versión 1.2.3.4.5 del agente')).map(([e]) => e)).not.toContain('IP_ADDRESS');
    });

    test('credit card only when the Luhn check passes (casos de prueba 2 y 3)', async () => {
        expect(await found('Mi tarjeta de crédito es 4532 0123 4567 8910')).toContainEqual(['CREDIT_CARD', '4532 0123 4567 8910']);
        expect((await found('El pedido 4532 0123 4567 8911')).map(([e]) => e)).not.toContain('CREDIT_CARD');
    });

    test('government IDs by country, validated by check digit (caso de prueba 19)', async () => {
        const text = 'CUIT 20-12345678-6, CPF 529.982.247-25, CNPJ 11.222.333/0001-81, NIF 123456789, SSN 123-45-6789, DNI 12345678Z, NIE X1234567L';
        const ids = (await found(text)).filter(([e]) => e === 'GOV_ID').map(([, value]) => value);
        expect(ids).toEqual(expect.arrayContaining(['20-12345678-6', '529.982.247-25', '11.222.333/0001-81', '123456789', '123-45-6789', '12345678Z', 'X1234567L']));
        expect((await found('CPF 529.982.247-26')).filter(([e]) => e === 'GOV_ID')).toEqual([]);
    });

    test('AR DNI and PT NIF only when introduced by their keyword', async () => {
        expect(await found('DNI 12.345.678')).toContainEqual(['GOV_ID', '12.345.678']);
        expect((await found('código 123456789')).filter(([e]) => e === 'GOV_ID')).toEqual([]);
    });

    test('passports: the ID after the keyword, never the filler word', async () => {
        expect(await found('his passport number X1234567')).toContainEqual(['GOV_ID', 'X1234567']);
        expect(await found('pasaporte nro. AAB123456')).toContainEqual(['GOV_ID', 'AAB123456']);
        expect((await found('his passport number, passport X1234567')).filter(([e]) => e === 'GOV_ID')).toEqual([['GOV_ID', 'X1234567']]);
        expect((await found('my passport expired')).filter(([e]) => e === 'GOV_ID')).toEqual([]);
    });

    test('phones from AR, BR, PT and US', async () => {
        const text = 'Llamá al 11 4567-8901, +55 (11) 98765-4321, +351 912 345 678 o +1 (555) 123-4567';
        const phones = (await found(text)).filter(([e]) => e === 'PHONE_NUMBER').map(([, value]) => value);
        expect(phones).toEqual(expect.arrayContaining(['11 4567-8901', '+55 (11) 98765-4321', '+351 912 345 678', '+1 (555) 123-4567']));
    });

    test('API keys, private keys and passwords', async () => {
        const text = 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz123 en mongodb://admin:s3cret@host/db y password=hunter2\n-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----';
        const result = await found(text);
        expect(result).toContainEqual(['API_KEY', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123']);
        expect(result).toContainEqual(['SECRET', 's3cret']);
        expect(result).toContainEqual(['SECRET', 'hunter2']);
        expect(result).toContainEqual(['SECRET', '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----']);
    });

    test('custom patterns from config', async () => {
        const detector = new RegexPiiDetector({ name: 'r', customPatterns: [{ entity: 'EMPLOYEE_ID', pattern: 'EMP-\\d{6}', score: 0.9 }] });
        const [d] = (await detector.analyze('legajo EMP-123456')).filter(x => x.entity === 'EMPLOYEE_ID');
        expect(d).toMatchObject({ entity: 'EMPLOYEE_ID', start: 7, end: 17, score: 0.9, filter: 'r' });
    });

    test('does not detect names (needs NER)', async () => {
        expect((await found('Hola Juan Pérez')).map(([e]) => e)).not.toContain('PERSON');
    });
});
