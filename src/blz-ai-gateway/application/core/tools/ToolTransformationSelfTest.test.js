// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolTransformationSelfTest = require('./ToolTransformationSelfTest.js');
const ToolTransformationRuntime = require('./ToolTransformationRuntime.js');

const tool = { name: 'debts__list', inputSchema: { type: 'object', properties: { debtorId: { type: 'string' }, app: { type: 'string' } }, required: ['debtorId', 'app'] } };

const runtime = new ToolTransformationRuntime({
    tools: {
        debts__list: {
            rename: 'consultar_deudas',
            inputSchema: { exclude: ['app'], fields: { debtorId: { rename: 'clienteId' } } },
            requestMapping: { app: "'BEE'" },
            responseMapping: "{ 'deudas': debts }",
            errorMapping: { 404: { message: 'No hay deudas' } },
        },
        debts__secret: { hidden: true },
    },
});

const run = (tests, tools = [tool]) => ToolTransformationSelfTest.run(runtime, tests, { tools });

describe('ToolTransformationSelfTest.validate', () => {
    test('a case needs a name, a tool and something to check', () => {
        expect(ToolTransformationSelfTest.validate({ name: 'x', tool: 'debts__list', expect: { visibleName: 'consultar_deudas' } })).toEqual([]);
        expect(ToolTransformationSelfTest.validate({})).toEqual(expect.arrayContaining([
            expect.stringContaining('`name`'), expect.stringContaining('`tool`'), expect.stringContaining('`expect`'),
        ]));
    });

    test('unknown keys and expectations without their input are reported', () => {
        const errors = ToolTransformationSelfTest.validate({ name: 'x', tool: 't', foo: 1, expect: { args: {}, resultz: 1 } });
        expect(errors).toEqual(expect.arrayContaining([
            'unknown key "foo"', 'unknown key "expect.resultz"', '`expect.args` needs `args`',
        ]));
    });
});

describe('ToolTransformationSelfTest.run', () => {
    test('no runtime or no cases → none', async () => {
        expect((await ToolTransformationSelfTest.run(null, [{ name: 'x' }])).status).toBe('none');
        expect((await run([])).status).toBe('none');
    });

    test('visible name, original args, mapped result and mapped error pass', async () => {
        const r = await run([{
            id: 'a', name: 'completo', tool: 'debts__list',
            args: { clienteId: '42' },
            result: { debts: [1, 2] },
            error: { status: 404, data: { detail: 'none' } },
            expect: {
                visibleName: 'consultar_deudas',
                args: { debtorId: '42', app: 'BEE' },
                result: { deudas: [1, 2] },
                errorContains: { message: 'No hay deudas', httpStatus: 404 },
            },
        }]);
        expect(r).toMatchObject({ status: 'passed', total: 1, passed: 1, failed: 0 });
        expect(r.results[0]).toMatchObject({ id: 'a', passed: true, failures: [], toolDefinition: 'registered', args: { debtorId: '42', app: 'BEE' } });
    });

    test('each unmet expectation is one failure', async () => {
        const r = await run([{
            name: 'mal', tool: 'debts__list',
            args: { clienteId: '42' },
            result: { debts: [] },
            error: { status: 500 },
            expect: { visibleName: 'otro', argsContains: { app: 'OTRA' }, result: { deudas: [1] }, error: { message: 'x' } },
        }]);
        expect(r.status).toBe('failed');
        expect(r.results[0].failures).toHaveLength(4);
        expect(r.results[0].failures[0]).toContain('"otro"');
    });

    test('hidden tools and rejected arguments can be expected', async () => {
        const r = await run([
            { name: 'oculto', tool: 'debts__secret', expect: { visibleName: null } },
            { name: 'rechazo', tool: 'debts__list', args: { debtorId: '42' }, expect: { argsRejected: true } },
            { name: 'sin mapeo', tool: 'debts__list', error: { status: 500 }, expect: { error: null } },
        ]);
        expect(r.results.map(x => [x.name, x.passed])).toEqual([['oculto', true], ['rechazo', true], ['sin mapeo', true]]);
        expect(r.results[1].argsError).toContain('Invalid arguments');
    });

    test('args expected but rejected: the failure says why', async () => {
        const r = await run([{ name: 'x', tool: 'debts__list', args: { otra: 1 }, expect: { argsContains: { app: 'BEE' } } }]);
        expect(r.results[0].failures[0]).toContain('Los argumentos se rechazaron');
    });

    test('an MCP result is taken as it is', async () => {
        const r = await run([{ name: 'mcp', tool: 'debts__list', result: { content: [{ type: 'text', text: '{"debts":[3]}' }] }, expect: { result: { deudas: [3] } } }]);
        expect(r.results[0].passed).toBe(true);
    });

    test('a tool not registered now runs on the saved copy, and never fails just for that', async () => {
        const snapshot = { name: 'debts__list', inputSchema: tool.inputSchema };
        const r = await run([
            { name: 'copia', tool: 'debts__list', toolSnapshot: snapshot, args: { clienteId: '1' }, expect: { args: { debtorId: '1', app: 'BEE' } } },
            { name: 'sin copia', tool: 'debts__list', expect: { visibleName: 'consultar_deudas' } },
        ], []);
        expect(r.results.map(x => [x.toolDefinition, x.passed])).toEqual([['snapshot', true], ['missing', true]]);
    });

    test('a mapping that fails at runtime is a failure, not a crash', async () => {
        const broken = new ToolTransformationRuntime({ tools: { debts__list: { responseMapping: '$error("boom")' } } });
        const r = await ToolTransformationSelfTest.run(broken, [{ name: 'x', tool: 'debts__list', result: { a: 1 }, expect: { resultContains: { a: 1 } } }], { tools: [tool] });
        expect(r.results[0]).toMatchObject({ passed: false, failures: [expect.stringContaining('Error al ejecutar la prueba')] });
    });
});
