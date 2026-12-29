// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const SecurityPolicy = require('./SecurityPolicy');

const regex = { name: 'regex', type: 'regex' };
const presidioEs = { name: 'presidio-es', type: 'presidio', languages: ['es'], analyzerUrl: 'http://localhost:5002/analyze' };

describe('SecurityPolicy', () => {
    test('applies defaults', () => {
        const policy = SecurityPolicy.from({ filters: [regex] });
        expect(policy.mode).toBe('enforce');
        expect(policy.failMode).toBe('closed');
        expect(policy.languages).toEqual({ supported: ['es', 'pt', 'en'], default: 'es', strategy: 'all' });
        expect(policy.inspect.roles).toEqual(['user', 'assistant', 'tool']);
        expect(policy.tokenFormat).toBe('<{entity}_{index}>');
        expect(policy.vault.ttlSeconds).toBe(3600);
        expect(policy.filters[0]).toMatchObject({ enabled: true, required: true });
    });

    test('ruleFor returns the rule of an entity per direction, with a default threshold', () => {
        const policy = SecurityPolicy.from({
            filters: [regex],
            rules: { input: [{ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE' }], output: [{ entity: 'API_KEY', action: 'MASK', threshold: 0.8 }] },
        });
        expect(policy.ruleFor('EMAIL_ADDRESS', 'input')).toEqual({ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.5 });
        expect(policy.ruleFor('EMAIL_ADDRESS', 'output')).toBeNull();
        expect(policy.ruleFor('API_KEY', 'output').threshold).toBe(0.8);
        expect(policy.usesReversibleActions()).toBe(true);
    });

    test('rejects REPLACE on API_KEY / SECRET (caso de prueba 16)', () => {
        expect(() => SecurityPolicy.from({ filters: [regex], rules: { input: [{ entity: 'API_KEY', action: 'REPLACE' }] } }))
            .toThrow('REPLACE is not allowed for "API_KEY"');
    });

    test('rejects ANONYMIZE/REPLACE in output rules', () => {
        expect(() => SecurityPolicy.from({ filters: [regex], rules: { output: [{ entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE' }] } }))
            .toThrow('rules.output: action ANONYMIZE not allowed');
    });

    test('rejects a PERSON rule without any NER filter enabled', () => {
        expect(() => SecurityPolicy.from({ filters: [regex, { ...presidioEs, enabled: false }], rules: { input: [{ entity: 'PERSON', action: 'MASK' }] } }))
            .toThrow('require at least one enabled presidio');
        expect(() => SecurityPolicy.from({ filters: [regex, presidioEs], rules: { input: [{ entity: 'PERSON', action: 'MASK' }] } }))
            .not.toThrow();
    });

    test('accepts entities from customPatterns and rejects unknown ones', () => {
        const filters = [{ ...regex, customPatterns: [{ entity: 'EMPLOYEE_ID', pattern: 'EMP-\\d{6}' }] }];
        expect(() => SecurityPolicy.from({ filters, rules: { input: [{ entity: 'EMPLOYEE_ID', action: 'MASK' }] } })).not.toThrow();
        expect(() => SecurityPolicy.from({ filters, rules: { input: [{ entity: 'SHOE_SIZE', action: 'MASK' }] } })).toThrow('unknown entity "SHOE_SIZE"');
    });

    test('rejects duplicated filter names, duplicated rules and unsupported filter languages', () => {
        expect(() => SecurityPolicy.from({ filters: [regex, regex] })).toThrow('duplicated filter name(s): regex');
        expect(() => SecurityPolicy.from({ filters: [regex], rules: { input: [{ entity: 'IBAN', action: 'MASK' }, { entity: 'IBAN', action: 'BLOCK' }] } }))
            .toThrow('more than one rule');
        expect(() => SecurityPolicy.from({ filters: [{ ...presidioEs, languages: ['fr'] }] })).toThrow('language(s) fr not in languages.supported');
    });

    test('rejects a structurally invalid config', () => {
        expect(() => SecurityPolicy.from({ filters: [regex], mode: 'audit' })).toThrow('Invalid security.dataProtection');
        expect(() => SecurityPolicy.from({})).toThrow('requires property "filters"');
    });

    test('rejects a config with every filter disabled', () => {
        expect(() => SecurityPolicy.from({ filters: [{ ...regex, enabled: false }] })).toThrow('at least one filter must be enabled');
    });

    test('localeFor maps a language to its REPLACE dictionary', () => {
        const policy = SecurityPolicy.from({ filters: [regex] });
        expect(policy.localeFor('pt')).toBe('pt-BR');
        expect(policy.localeFor('en')).toBe('en-US');
        expect(policy.localeFor('fr')).toBe('es-AR');
    });
});
