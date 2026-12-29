// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolTransformationDiff = require('./ToolTransformationDiff.js');

const base = {
    tools: {
        debts__list: {
            rename: 'consultar_deudas',
            description: 'Deudas del cliente',
            inputSchema: { exclude: ['app'], fields: { debtorId: { rename: 'clienteId', description: 'CPF' } } },
            requestMapping: { app: "'BEE'" },
            responseMapping: '{ "deudas": debts }',
            errorMapping: { 404: { message: 'No existe.' } },
        },
    },
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const change = (fn) => { const next = clone(base); fn(next.tools.debts__list, next.tools); return ToolTransformationDiff.suggestBump(base, next); };

describe('ToolTransformationDiff.suggestBump', () => {
    test('first version → major', () => {
        expect(ToolTransformationDiff.suggestBump(null, base)).toEqual({ bump: 'major', reasons: ['first version'] });
    });

    test('no change → patch', () => {
        expect(ToolTransformationDiff.suggestBump(base, clone(base))).toEqual({ bump: 'patch', reasons: ['no changes'] });
    });

    test('texts only (descriptions, error messages) → patch', () => {
        expect(change(e => { e.description = 'Otra'; e.inputSchema.fields.debtorId.description = 'Otro'; e.errorMapping[404].message = 'Nope.'; }).bump).toBe('patch');
    });

    test('additions: a new tool, an optional LLM argument, a new mapped status → minor', () => {
        expect(change((e, tools) => { tools.payments__x = { description: 'x' }; }).bump).toBe('minor');
        expect(change(e => { e.inputSchema.add = { soloVencidas: { type: 'boolean' } }; }).bump).toBe('minor');
        expect(change(e => { e.errorMapping[409] = { message: 'x' }; }).bump).toBe('minor');
    });

    test('incompatible changes → major', () => {
        expect(change((e, tools) => { delete tools.debts__list; }).bump).toBe('major');
        expect(change(e => { e.rename = 'deudas'; }).bump).toBe('major');
        expect(change(e => { e.hidden = true; }).bump).toBe('major');
        expect(change(e => { e.inputSchema.fields.debtorId.rename = 'cpf'; }).bump).toBe('major');
        expect(change(e => { e.inputSchema.add = { cpf: { type: 'string', required: true } }; }).bump).toBe('major');
        expect(change(e => { e.responseMapping = 'debts'; }).bump).toBe('major');
        expect(change(e => { delete e.errorMapping[404]; }).bump).toBe('major');
    });

    test('the biggest change wins, and every reason is listed', () => {
        const r = change((e, tools) => { e.rename = 'x'; e.description = 'y'; tools.other = {}; });
        expect(r.bump).toBe('major');
        expect(r.reasons).toEqual(['debts__list: changes rename', 'other: now transformed']);
    });
});
