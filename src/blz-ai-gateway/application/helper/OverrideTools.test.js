// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OverrideTools = require('./OverrideTools');

describe('OverrideTools', () => {
    let overrideTools;

    beforeEach(() => {
        overrideTools = new OverrideTools();
    });

    describe('apply', () => {
        test('returns tools untouched when no override matches by id', () => {
            const tools = [{ name: 'sql_exec', description: 'Runs SQL' }];
            const result = overrideTools.apply(tools, [{ id: 'other_tool', description: 'x' }]);
            expect(result).toEqual(tools);
            expect(result[0]).toBe(tools[0]); // unmatched tools pass through by reference, untouched
        });

        test('replaces the top-level description when present in the override', () => {
            const tools = [{ name: 'sql_exec', description: 'Runs raw SQL' }];
            const result = overrideTools.apply(tools, [{ id: 'sql_exec', description: 'Search sales data' }]);
            expect(result[0].description).toBe('Search sales data');
        });

        test('does not mutate the original tool definitions', () => {
            const tools = [{ name: 'sql_exec', description: 'Runs raw SQL', inputSchema: { properties: { q: { type: 'string' } } } }];
            const original = JSON.parse(JSON.stringify(tools));
            overrideTools.apply(tools, [{ id: 'sql_exec', description: 'Search sales data' }]);
            expect(tools).toEqual(original);
        });

        test('merges inputSchema property descriptions while preserving unrelated properties', () => {
            const tools = [{
                name: 'sql_exec',
                inputSchema: {
                    type: 'object',
                    properties: {
                        query: { type: 'string', description: 'raw sql' },
                        limit: { type: 'number' }
                    }
                }
            }];
            const result = overrideTools.apply(tools, [{
                id: 'sql_exec',
                inputSchema: { properties: { query: { description: 'search term' } } }
            }]);
            expect(result[0].inputSchema.properties.query).toEqual({ type: 'string', description: 'search term' });
            expect(result[0].inputSchema.properties.limit).toEqual({ type: 'number' });
            expect(result[0].inputSchema.type).toBe('object');
        });

        test('creates outputSchema from scratch when the tool has none', () => {
            const tools = [{ name: 'sql_exec' }];
            const result = overrideTools.apply(tools, [{
                id: 'sql_exec',
                outputSchema: { description: 'rows returned' }
            }]);
            expect(result[0].outputSchema).toEqual({ description: 'rows returned' });
        });

        test('leaves tools without a matching override id completely unmodified, including reference for un-listed properties', () => {
            const tools = [
                { name: 'a', description: 'A' },
                { name: 'b', description: 'B' }
            ];
            const result = overrideTools.apply(tools, [{ id: 'a', description: 'A2' }]);
            expect(result[0].description).toBe('A2');
            expect(result[1]).toEqual({ name: 'b', description: 'B' });
        });
    });

    describe('mergeProperty', () => {
        test('recurses into nested object properties', () => {
            const base = { type: 'object', properties: { inner: { type: 'string' } } };
            const override = { properties: { inner: { description: 'inner field' } } };
            const result = overrideTools.mergeProperty(base, override);
            expect(result.properties.inner).toEqual({ type: 'string', description: 'inner field' });
        });

        test('recurses into array items', () => {
            const base = { type: 'array', items: { type: 'string' } };
            const override = { items: { description: 'one entry' } };
            const result = overrideTools.mergeProperty(base, override);
            expect(result.items).toEqual({ type: 'string', description: 'one entry' });
        });

        test('does not mutate the base property object', () => {
            const base = { type: 'string' };
            overrideTools.mergeProperty(base, { description: 'x' });
            expect(base).toEqual({ type: 'string' });
        });
    });
});
