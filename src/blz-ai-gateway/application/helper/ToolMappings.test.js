// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolMappings = require('./ToolMappings.js');

describe('ToolMappings', () => {
  test('compileExpression compiles a string, or an object as its JSON', async () => {
    expect(await ToolMappings.compileExpression('a + 1').evaluate({ a: 1 })).toBe(2);
    expect(await ToolMappings.compileExpression({ x: 'a' }).evaluate({ a: 1 })).toEqual({ x: 'a' });
  });

  test('compileResponseMapping: none or "$" is null (identity)', () => {
    expect(ToolMappings.compileResponseMapping(undefined)).toBeNull();
    expect(ToolMappings.compileResponseMapping('$')).toBeNull();
    expect(ToolMappings.compileResponseMapping('a')).not.toBeNull();
  });

  test('compileRequestMapping keeps the headers / query / body shape', async () => {
    const m = ToolMappings.compileRequestMapping({ headers: { H: "'h' & a" }, query: { q: 'a' }, body: '{ "b": a }' });
    expect(await m.headers.H.evaluate({ a: 1 })).toBe('h1');
    expect(await m.query.q.evaluate({ a: 1 })).toBe(1);
    expect(await m.body.evaluate({ a: 1 })).toEqual({ b: 1 });
    expect(ToolMappings.compileRequestMapping(null)).toBeNull();
  });

  test('compileErrorMapping: objects as-is, strings as async evaluators', async () => {
    const m = ToolMappings.compileErrorMapping({ 404: { message: 'x' }, default: "'e: ' & code" });
    expect(m['404']).toEqual({ message: 'x' });
    expect(await m.default({ code: 7 })).toBe('e: 7');
    expect(ToolMappings.compileErrorMapping('nope')).toBeNull();
  });

  test('options are jsonata guardrails: stack depth', async () => {
    // Not a tail call: jsonata optimizes tail calls, which never grow the stack.
    const expr = ToolMappings.compileExpression('($f := function($n) { 1 + $f($n + 1) }; $f(0))', { stack: 20, timeout: 1000 });
    await expect(expr.evaluate({})).rejects.toMatchObject({ code: 'D1011' });
  });

  test('options are jsonata guardrails: timeout (a tail-recursive loop)', async () => {
    const expr = ToolMappings.compileExpression('($f := function($n) { $f($n + 1) }; $f(0))', { timeout: 50 });
    await expect(expr.evaluate({})).rejects.toMatchObject({ code: 'D1012' });
  });

  test('buildInlineSchema: nested objects and arrays, required children', () => {
    expect(ToolMappings.buildInlineSchema({
      type: 'array',
      items: { properties: { a: { type: 'integer', required: true }, b: { items: { type: 'string' }, type: 'array' } } },
    })).toEqual({
      type: 'array',
      items: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'array', items: { type: 'string' } } }, required: ['a'] },
    });
  });
});
