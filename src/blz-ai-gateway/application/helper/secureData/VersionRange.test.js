// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const VersionRange = require('./VersionRange');
const ConfigurationRef = require('./ConfigurationRef');
const PolicyDiff = require('./PolicyDiff');

describe('VersionRange', () => {
    test('versions: semver, prereleases allowed, no v prefix or build metadata', () => {
        expect(['1.5.2', '0.1.0', '1.6.0-beta.1', '2.0.0-rc.1'].every(VersionRange.isVersion)).toBe(true);
        expect(['v1.5.2', '1.5', '1.5.2+build', 'latest', ''].some(VersionRange.isVersion)).toBe(false);
        expect(() => VersionRange.assertVersion('1.5')).toThrow(expect.objectContaining({ httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' }));
    });

    test.each([
        ['^1.5.2', ['1.5.2', '1.5.3', '1.6.0', '1.99.0'], ['1.5.1', '2.0.0', '1.6.0-beta.1']],
        ['~1.5.2', ['1.5.2', '1.5.9'], ['1.6.0', '1.5.1']],
        ['1.5.2', ['1.5.2'], ['1.5.3']],
        ['>=1.2.0 <1.8.0', ['1.2.0', '1.7.9'], ['1.8.0', '1.1.9']],
        ['*', ['0.0.1', '9.0.0'], ['1.6.0-beta.1']],
        ['>=1.6.0-beta.0', ['1.6.0-beta.1', '1.6.0', '2.0.0'], ['1.5.9']],
    ])('range %s', (range, inside, outside) => {
        expect(VersionRange.isRange(range)).toBe(true);
        inside.forEach(v => expect([v, VersionRange.satisfies(v, range)]).toEqual([v, true]));
        outside.forEach(v => expect([v, VersionRange.satisfies(v, range)]).toEqual([v, false]));
    });

    test('invalid ranges are rejected', () => {
        expect(VersionRange.isRange('not a range')).toBe(false);
        expect(() => VersionRange.assertRange('')).toThrow('not a valid version range');
    });

    test('latestInMajor and bump', () => {
        expect(VersionRange.latestInMajor(['1.4.1', '1.5.2', '2.0.0'], '1.4.2')).toBe('1.5.2');
        expect(VersionRange.latestInMajor(['2.0.0'], '1.4.2')).toBeNull();
        expect(VersionRange.bump('1.5.2', 'patch')).toBe('1.5.3');
        expect(VersionRange.bump('1.5.2', 'minor')).toBe('1.6.0');
        expect(VersionRange.bump('1.5.2', 'major')).toBe('2.0.0');
        expect(VersionRange.bump(null, 'minor')).toBe('1.0.0');
    });
});

describe('ConfigurationRef', () => {
    test('name@version and name@range, string or object', () => {
        expect(ConfigurationRef.parseVersion('empresa-x-brasil@1.5.2')).toEqual({ configuration: 'empresa-x-brasil', version: '1.5.2' });
        expect(ConfigurationRef.parseVersion({ configuration: 'a', version: '1.0.0-beta.1' })).toEqual({ configuration: 'a', version: '1.0.0-beta.1' });
        expect(ConfigurationRef.parseRange('empresa-x-brasil@^1.5.2')).toEqual({ configuration: 'empresa-x-brasil', range: '^1.5.2' });
        expect(ConfigurationRef.parseRange('cfg')).toEqual({ configuration: 'cfg', range: '*' });
        expect(ConfigurationRef.format({ configuration: 'a', version: '1.0.0' })).toBe('a@1.0.0');
    });

    test('display names: uppercase, spaces and accents are fine', () => {
        expect(ConfigurationRef.parseVersion('Demo Brasil@1.0.0')).toEqual({ configuration: 'Demo Brasil', version: '1.0.0' });
        expect(ConfigurationRef.parseRange('Configuración Perú@^1.0.0')).toEqual({ configuration: 'Configuración Perú', range: '^1.0.0' });
        expect(ConfigurationRef.assertName('Default')).toBe('Default');
    });

    test('rejects bad names and an exact version that is a range', () => {
        for (const bad of ['a@b', 'a/b', 'a#b', ' lead', 'trail ', '', 'x'.repeat(65)]) {
            expect(() => ConfigurationRef.assertName(bad)).toThrow('configuration name');
        }
        expect(() => ConfigurationRef.parseVersion('cfg@^1.0.0')).toThrow('not a valid semantic version');
        expect(() => ConfigurationRef.parseVersion('cfg')).toThrow();
    });
});

describe('PolicyDiff.suggestBump', () => {
    const base = {
        filters: [{ name: 'regex', type: 'regex' }],
        rules: {
            input: [{ entity: 'EMAIL_ADDRESS', action: 'REPLACE', threshold: 0.7 }, { entity: 'IBAN', action: 'MASK', threshold: 0.8 }],
            output: [{ entity: 'API_KEY', action: 'MASK' }],
        },
    };
    const withInput = (input) => ({ ...base, rules: { ...base.rules, input } });
    const [email, iban] = base.rules.input;

    test.each([
        ['umbral', withInput([{ ...email, threshold: 0.8 }, iban]), 'patch'],
        ['regla nueva', withInput([email, iban, { entity: 'GOV_ID', action: 'MASK' }]), 'minor'],
        ['MASK → BLOCK', withInput([email, { ...iban, action: 'BLOCK' }]), 'minor'],
        ['REPLACE → ANONYMIZE', withInput([{ ...email, action: 'ANONYMIZE' }, iban]), 'major'],
        ['regla eliminada', withInput([email]), 'major'],
        ['tokenFormat', { ...base, tokenFormat: '[{entity}-{index}]' }, 'major'],
        ['monitor', { ...base, mode: 'monitor' }, 'major'],
        ['protección desactivada', { ...base, enabled: false }, 'major'],
        ['filtro agregado', { ...base, filters: [...base.filters, { name: 'regex2', type: 'regex' }] }, 'minor'],
        ['sin cambios', base, 'patch'],
    ])('%s → %s', (_, next, bump) => {
        expect(PolicyDiff.suggestBump(base, next).bump).toBe(bump);
    });

    test('first version → major (1.0.0)', () => {
        expect(PolicyDiff.suggestBump(null, base)).toEqual({ bump: 'major', reasons: ['primera versión'] });
    });
});
