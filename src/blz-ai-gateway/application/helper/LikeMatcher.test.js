// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LikeMatcher = require('./LikeMatcher');

describe('LikeMatcher', () => {
    describe('toMongoRegex', () => {
        test('no wildcard anchors both ends (exact, case-insensitive)', () => {
            expect(LikeMatcher.toMongoRegex('abc')).toEqual({ source: '^abc$', options: 'i' });
        });
        test('leading % anchors only the end', () => {
            expect(LikeMatcher.toMongoRegex('%abc')).toEqual({ source: 'abc$', options: 'i' });
        });
        test('trailing % anchors only the start', () => {
            expect(LikeMatcher.toMongoRegex('abc%')).toEqual({ source: '^abc', options: 'i' });
        });
        test('both % strips both anchors', () => {
            expect(LikeMatcher.toMongoRegex('%abc%')).toEqual({ source: 'abc', options: 'i' });
        });
        test('escapes regex special characters in the core', () => {
            expect(LikeMatcher.toMongoRegex('a.b*c')).toEqual({ source: '^a\\.b\\*c$', options: 'i' });
        });
    });

    describe('toPredicate', () => {
        test('exact match is case-insensitive', () => {
            const predicate = LikeMatcher.toPredicate('Debtor');
            expect(predicate('debtor')).toBe(true);
            expect(predicate('DEBTOR')).toBe(true);
            expect(predicate('debtorX')).toBe(false);
        });
        test('prefix pattern (trailing %) matches start only', () => {
            const predicate = LikeMatcher.toPredicate('deb%');
            expect(predicate('debtorManagement')).toBe(true);
            expect(predicate('xdebtor')).toBe(false);
        });
        test('suffix pattern (leading %) matches end only', () => {
            const predicate = LikeMatcher.toPredicate('%Aid');
            expect(predicate('FinancialAid')).toBe(true);
            expect(predicate('AidStation')).toBe(false);
        });
        test('contains pattern (both %) matches anywhere', () => {
            const predicate = LikeMatcher.toPredicate('%anage%');
            expect(predicate('debtorManagement')).toBe(true);
            expect(predicate('other')).toBe(false);
        });
        test('non-string values never match', () => {
            const predicate = LikeMatcher.toPredicate('%abc%');
            expect(predicate(123)).toBe(false);
            expect(predicate(null)).toBe(false);
            expect(predicate(undefined)).toBe(false);
        });
    });
});
