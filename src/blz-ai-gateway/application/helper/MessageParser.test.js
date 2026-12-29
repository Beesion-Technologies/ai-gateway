// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MessageParser = require('./MessageParser');

describe('MessageParser', () => {
    let parser;

    beforeEach(() => {
        parser = new MessageParser();
    });

    describe('parse — unknown format', () => {
        test('returns a failure result for an unsupported target format', () => {
            const result = parser.parse('hello', 'xml');
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Unknown format/);
        });
    });

    describe('parse — json', () => {
        test('extracts JSON from a ```json fenced block', () => {
            const message = 'Here is the result:\n```json\n{"a": 1, "b": [2, 3]}\n```\nThanks.';
            const result = parser.parse(message, 'json');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ a: 1, b: [2, 3] });
        });

        test('parses an already-clean JSON message with no fences', () => {
            const result = parser.parse('{"a": 1}', 'json');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ a: 1 });
        });

        test('extracts the first balanced JSON object out of surrounding prose', () => {
            const message = 'Sure, the model is { "name": "Debtor", "fields": ["id", "balance"] } — let me know.';
            const result = parser.parse(message, 'json');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ name: 'Debtor', fields: ['id', 'balance'] });
        });

        test('ignores brackets that appear inside string values when balancing', () => {
            const message = 'noise { before {"note": "use [brackets] carefully"} after';
            const result = parser.parse(message, 'json');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ note: 'use [brackets] carefully' });
        });

        test('picks the array when it starts before the object', () => {
            const message = 'prefix [1, 2, 3] then {"a": 1}';
            const result = parser.parse(message, 'json');
            expect(result.data).toEqual([1, 2, 3]);
        });

        test('fails gracefully when no valid JSON is present', () => {
            const result = parser.parse('just plain prose, no structure here', 'json');
            expect(result.success).toBe(false);
            expect(result.data).toBeNull();
            expect(result.error).toMatch(/Could not extract/);
        });
    });

    describe('parse — yaml', () => {
        test('extracts YAML from a ```yaml fenced block', () => {
            const message = '```yaml\nname: Debtor\nfields:\n  - id\n  - balance\n```';
            const result = parser.parse(message, 'yaml');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ name: 'Debtor', fields: ['id', 'balance'] });
        });

        test('extracts YAML from a ```yml fenced block', () => {
            const message = '```yml\nname: Debtor\n```';
            const result = parser.parse(message, 'yaml');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ name: 'Debtor' });
        });

        test('parses raw YAML with no fences', () => {
            const result = parser.parse('name: Debtor\nactive: true', 'yaml');
            expect(result.success).toBe(true);
            expect(result.data).toEqual({ name: 'Debtor', active: true });
        });

        test('rejects a scalar-only YAML document (must be an object)', () => {
            const result = parser.parse('just a scalar string', 'yaml');
            expect(result.success).toBe(false);
        });
    });

    describe('parse — text', () => {
        test('unwraps any fenced block regardless of language tag', () => {
            const result = parser.parse('```txt\nplain content\n```', 'text');
            expect(result.success).toBe(true);
            expect(result.data).toBe('plain content');
        });

        test('falls back to the trimmed raw message when there is no fence', () => {
            const result = parser.parse('  hello world  ', 'text');
            expect(result.success).toBe(true);
            expect(result.data).toBe('hello world');
        });

        test('reports failure for an empty message', () => {
            const result = parser.parse('   ', 'text');
            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Empty message/);
        });
    });
});
