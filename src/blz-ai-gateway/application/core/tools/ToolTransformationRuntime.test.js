// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolTransformationRuntime = require('./ToolTransformationRuntime.js');

const listDebts = {
  name: 'debts__listDebtorDebts',
  description: 'List the debts of a debtor',
  inputSchema: {
    type: 'object',
    properties: {
      debtorId: { type: 'string', description: 'Debtor id' },
      consumerAppId: { type: 'string' },
      status: { type: 'string' },
      page: { type: 'integer' },
    },
    required: ['debtorId', 'consumerAppId'],
  },
  outputSchema: { type: 'object', properties: { debts: { type: 'array' } } },
  annotations: { connection: 'debts', enabled: true },
};
const deletePromise = {
  name: 'payments__deletePromise',
  description: 'Delete a payment promise',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  annotations: { connection: 'payments' },
};
const getDebt = {
  name: 'debts__getDebt',
  description: 'Get one debt',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { connection: 'debts' },
};
const registered = [listDebts, deletePromise, getDebt];

const document = {
  tools: {
    debts__listDebtorDebts: {
      rename: 'consultar_deudas',
      description: 'Devuelve las deudas del cliente.',
      inputSchema: {
        exclude: ['consumerAppId'],
        fields: {
          debtorId: { rename: 'clienteId', description: 'CPF del cliente' },
          status: { enum: ['OPEN', 'OVERDUE'] },
        },
        add: {
          soloVencidas: { type: 'boolean', description: 'Solo vencidas' },
        },
      },
      requestMapping: {
        consumerAppId: "'BEE-AI'",
        status: "soloVencidas ? 'OVERDUE' : status",
      },
      responseMapping: '{ "deudas": debts.{ "id": id, "saldo": balance } }',
      errorMapping: {
        404: { message: 'El cliente no existe.', hint: 'Verificá el CPF.' },
        default: "{ 'message': 'No se pudo consultar: ' & error }",
      },
    },
    payments__deletePromise: { hidden: true },
  },
};

const json = (v) => JSON.parse(JSON.stringify(v));

describe('ToolTransformationRuntime — validate()', () => {
  test('a well-formed document passes, with and without the registered tools', () => {
    expect(ToolTransformationRuntime.validate(document)).toEqual({ errors: [], warnings: [] });
    expect(ToolTransformationRuntime.validate(document, { tools: registered })).toEqual({ errors: [], warnings: [] });
  });

  test('rejects unknown keys, bad shapes and invalid JSONata', () => {
    const { errors } = ToolTransformationRuntime.validate({
      tools: {
        a: { renme: 'x', hidden: 'yes', inputSchema: { exclud: [], fields: { f: { renam: 'g' } } } },
        b: { requestMapping: 'foo(', responseMapping: 3, errorMapping: { 99: {}, 404: 'bar(' } },
      },
      extra: true,
    });
    expect(errors).toEqual(expect.arrayContaining([
      'unknown key "extra" (expected "tools")',
      'tools.a: unknown key "renme"',
      'tools.a.hidden: must be true or false',
      'tools.a.inputSchema: unknown key "exclud"',
      'tools.a.inputSchema.fields.f: unknown key "renam"',
      'tools.b.responseMapping: must be a JSONata expression (string)',
      'tools.b.errorMapping: "99" is not an HTTP status or "default"',
    ]));
    expect(errors.some(e => e.startsWith('tools.b.requestMapping: invalid JSONata'))).toBe(true);
    expect(errors.some(e => e.startsWith('tools.b.errorMapping.404: invalid JSONata'))).toBe(true);
  });

  test('rejects invalid and duplicated tool names', () => {
    const { errors } = ToolTransformationRuntime.validate({
      tools: { a: { rename: 'bad name!' }, b: { rename: 'same' }, c: { rename: 'same' } },
    });
    expect(errors).toEqual([
      'tools.a.rename: "bad name!" is not a valid MCP tool name (letters, digits, _ . -, up to 128)',
      'tools.c.rename: "same" is also the new name of "b"',
    ]);
  });

  test('a rename cannot take the name of another visible tool', () => {
    const doc = { tools: { debts__listDebtorDebts: { rename: 'debts__getDebt', inputSchema: { exclude: ['consumerAppId'] }, requestMapping: { consumerAppId: "'x'" } } } };
    expect(ToolTransformationRuntime.validate(doc, { tools: registered }).errors)
      .toEqual(['tools.debts__listDebtorDebts.rename: "debts__getDebt" is already the name of another tool']);
    // …unless that tool is hidden (or renamed away) for the Tenant.
    doc.tools.debts__getDebt = { hidden: true };
    expect(ToolTransformationRuntime.validate(doc, { tools: registered }).errors).toEqual([]);
  });

  test('an excluded required argument needs a value from requestMapping', () => {
    const doc = { tools: { debts__listDebtorDebts: { inputSchema: { exclude: ['consumerAppId'] } } } };
    expect(ToolTransformationRuntime.validate(doc, { tools: registered }).errors)
      .toEqual(['tools.debts__listDebtorDebts.inputSchema.exclude: "consumerAppId" is required by the tool, so requestMapping must give its value']);
    // A whole-args requestMapping is trusted to produce it.
    doc.tools.debts__listDebtorDebts.requestMapping = "$merge([$, { 'consumerAppId': 'x' }])";
    expect(ToolTransformationRuntime.validate(doc, { tools: registered }).errors).toEqual([]);
  });

  test('two arguments may not end up with the same name', () => {
    const doc = { tools: { debts__listDebtorDebts: { inputSchema: { fields: { status: { rename: 'page' } }, add: { debtorId: { type: 'string' } } } } } };
    const { errors } = ToolTransformationRuntime.validate(doc, { tools: registered });
    expect(errors.filter(e => e.includes('two arguments'))).toHaveLength(2);
    expect(errors).toEqual(expect.arrayContaining([
      'tools.debts__listDebtorDebts.inputSchema: two arguments would be called "page"',
      'tools.debts__listDebtorDebts.inputSchema: two arguments would be called "debtorId"',
    ]));
  });

  test('warns about tools and arguments that are not registered (stale)', () => {
    const doc = { tools: { gone__tool: { description: 'x' }, debts__getDebt: { inputSchema: { fields: { nope: { description: 'x' } } } } } };
    expect(ToolTransformationRuntime.validate(doc, { tools: registered })).toEqual({
      errors: [],
      warnings: ['tools.gone__tool: there is no registered tool "gone__tool"', 'tools.debts__getDebt: the tool has no argument "nope"'],
    });
  });

  test('the constructor refuses an invalid document with 400 INVALID_TOOL_TRANSFORMATION', () => {
    expect(() => new ToolTransformationRuntime({ tools: { a: { rename: 1 } } }))
      .toThrow(expect.objectContaining({ httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' }));
  });
});

describe('ToolTransformationRuntime — what the Tenant sees', () => {
  const runtime = new ToolTransformationRuntime(document, { ref: { configuration: 'demo-brasil', version: '1.2.0' } });

  test('rename, description, input schema (exclude / fields / add) and annotations', () => {
    const tool = runtime.transformTool(listDebts);
    expect(tool.name).toBe('consultar_deudas');
    expect(tool.description).toBe('Devuelve las deudas del cliente.');
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        clienteId: { type: 'string', description: 'CPF del cliente' },
        status: { type: 'string', enum: ['OPEN', 'OVERDUE'] },
        page: { type: 'integer' },
        soloVencidas: { type: 'boolean', description: 'Solo vencidas' },
      },
      required: ['clienteId'],
    });
    expect(tool.annotations).toEqual({
      connection: 'debts',
      enabled: true,
      transformation: { originalName: 'debts__listDebtorDebts', configuration: 'demo-brasil', version: '1.2.0' },
    });
  });

  test('never mutates the original tool', () => {
    const before = json(listDebts);
    runtime.transformTool(listDebts);
    expect(listDebts).toEqual(before);
  });

  test('a responseMapping drops the original outputSchema; an explicit one replaces it', () => {
    expect(runtime.transformTool(listDebts).outputSchema).toBeUndefined();
    const r = new ToolTransformationRuntime({ tools: { debts__listDebtorDebts: { responseMapping: 'debts', outputSchema: { type: 'array' } } } });
    expect(r.transformTool(listDebts).outputSchema).toEqual({ type: 'array' });
    const plain = new ToolTransformationRuntime({ tools: { debts__listDebtorDebts: { description: 'x' } } });
    expect(plain.transformTool(listDebts).outputSchema).toEqual(listDebts.outputSchema);
  });

  test('hidden tools are left out; tools not in the version pass through untouched', () => {
    expect(runtime.transformTool(deletePromise)).toBeNull();
    expect(runtime.transformTool(getDebt)).toBe(getDebt);
    expect(runtime.transformTools(registered).map(t => t.name)).toEqual(['consultar_deudas', 'debts__getDebt']);
  });

  test('a tool whose referenced arguments disappeared is marked stale', () => {
    const changed = { ...listDebts, inputSchema: { type: 'object', properties: { debtorId: { type: 'string' } } } };
    expect(runtime.transformTool(changed).annotations.transformation.stale).toBe(true);
  });

  test('visibleName() and resolveCall()', () => {
    expect(runtime.visibleName('debts__listDebtorDebts')).toBe('consultar_deudas');
    expect(runtime.visibleName('payments__deletePromise')).toBeNull();
    expect(runtime.visibleName('debts__getDebt')).toBe('debts__getDebt');

    expect(runtime.resolveCall('consultar_deudas')).toBe('debts__listDebtorDebts');
    expect(runtime.resolveCall('debts__listDebtorDebts')).toBeNull();   // renamed away
    expect(runtime.resolveCall('payments__deletePromise')).toBeNull();  // hidden
    expect(runtime.resolveCall('debts__getDebt')).toBe('debts__getDebt');
    expect(runtime.resolveCall('unknown')).toBe('unknown');             // the repository decides
  });
});

describe('ToolTransformationRuntime — calls', () => {
  const runtime = new ToolTransformationRuntime(document);

  test('mapArgs: renames back, drops add-only arguments, fills excluded ones from requestMapping', async () => {
    expect(await runtime.mapArgs(listDebts, { clienteId: '529', soloVencidas: true, page: 2 }))
      .toEqual({ debtorId: '529', page: 2, consumerAppId: 'BEE-AI', status: 'OVERDUE' });
  });

  test('mapArgs: a mapping that yields undefined removes the argument', async () => {
    expect(await runtime.mapArgs(listDebts, { clienteId: '529' }))
      .toEqual({ debtorId: '529', consumerAppId: 'BEE-AI' });
  });

  test('mapArgs: validates against the transformed schema (400 INVALID_TOOL_ARGUMENTS)', async () => {
    await expect(runtime.mapArgs(listDebts, { debtorId: '529' }))
      .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_ARGUMENTS' });
    await expect(runtime.mapArgs(listDebts, { clienteId: '529', status: 'PAID' }))
      .rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_TOOL_ARGUMENTS' });
  });

  test('mapArgs: a whole-args expression must produce an object', async () => {
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { requestMapping: "{ 'id': $uppercase(id) }" } } });
    expect(await r.mapArgs(getDebt, { id: 'ab' })).toEqual({ id: 'AB' });
    const bad = new ToolTransformationRuntime({ tools: { debts__getDebt: { requestMapping: '"text"' } } });
    await expect(bad.mapArgs(getDebt, { id: 'ab' })).rejects.toMatchObject({ httpStatus: 400, code: 'TOOL_TRANSFORMATION_FAILED' });
  });

  test('mapArgs: tools not in the version get their arguments unchanged', async () => {
    const args = { id: 'x', anything: 1 };
    expect(await runtime.mapArgs(getDebt, args)).toBe(args);
  });

  test('mapArgs: a runtime error in an expression is 400 TOOL_TRANSFORMATION_FAILED', async () => {
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { requestMapping: { id: '$error("boom")' } } } });
    await expect(r.mapArgs(getDebt, { id: 'x' })).rejects.toMatchObject({ httpStatus: 400, code: 'TOOL_TRANSFORMATION_FAILED' });
  });

  test('evaluation guardrails stop a runaway expression', async () => {
    const r = new ToolTransformationRuntime(
      { tools: { debts__getDebt: { requestMapping: { id: '($f := function($n) { $f($n + 1) }; $f(0))' } } } },
      { evaluationTimeoutMs: 50, stackLimit: 50 },
    );
    await expect(r.mapArgs(getDebt, { id: 'x' })).rejects.toMatchObject({
      httpStatus: 400, code: 'TOOL_TRANSFORMATION_FAILED',
      message: 'requestMapping.id of tool "debts__getDebt" failed: expression took too long (limit 50 ms)',
    });
  });

  test('mapResult: shapes structuredContent or the JSON of the text block', async () => {
    const raw = { debts: [{ id: 1, balance: 10, extra: 'x' }, { id: 2, balance: 5 }] };
    const expected = { deudas: [{ id: 1, saldo: 10 }, { id: 2, saldo: 5 }] };

    const fromText = await runtime.mapResult('debts__listDebtorDebts', { content: [{ type: 'text', text: JSON.stringify(raw) }], _meta: { a: 1 } });
    expect(json(fromText)).toEqual({ _meta: { a: 1 }, content: [{ type: 'text', text: JSON.stringify(expected) }], structuredContent: expected });

    const fromStructured = await runtime.mapResult('debts__listDebtorDebts', { content: [], structuredContent: raw });
    expect(json(fromStructured.structuredContent)).toEqual(expected);
  });

  test('mapResult: a non-object value goes only as text', async () => {
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { responseMapping: 'items.id' } } });
    const out = await r.mapResult('debts__getDebt', { structuredContent: { items: [{ id: 1 }, { id: 2 }] } });
    expect(out).toEqual({ content: [{ type: 'text', text: '[1,2]' }] });
  });

  test('mapResult: error results, tools without responseMapping and other tools are unchanged', async () => {
    const error = { isError: true, content: [{ type: 'text', text: 'Error: x' }] };
    expect(await runtime.mapResult('debts__listDebtorDebts', error)).toBe(error);
    const ok = { content: [{ type: 'text', text: '{}' }] };
    expect(await runtime.mapResult('debts__getDebt', ok)).toBe(ok);
  });

  test('mapResult: a failing responseMapping is 502 TOOL_TRANSFORMATION_FAILED', async () => {
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { responseMapping: '$error("bad")' } } });
    await expect(r.mapResult('debts__getDebt', { structuredContent: {} })).rejects.toMatchObject({ httpStatus: 502, code: 'TOOL_TRANSFORMATION_FAILED' });
  });

  test('mapError: a status mapping is a normal result with httpStatus', async () => {
    const out = await runtime.mapError('debts__listDebtorDebts', { status: 404, data: {} });
    const value = { httpStatus: 404, message: 'El cliente no existe.', hint: 'Verificá el CPF.' };
    expect(out).toEqual({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
    expect(out.isError).toBeUndefined();
  });

  test('mapError: default applies to unmapped statuses and to plain error results (JSONata over the data)', async () => {
    const withStatus = await runtime.mapError('debts__listDebtorDebts', { status: 500, data: { error: 'timeout' } });
    expect(json(withStatus.structuredContent)).toEqual({ httpStatus: 500, message: 'No se pudo consultar: timeout' });
    const plainError = await runtime.mapError('debts__listDebtorDebts', { data: { error: 'x' } });
    expect(json(plainError.structuredContent)).toEqual({ message: 'No se pudo consultar: x' });
  });

  test('mapError: null when nothing applies', async () => {
    expect(await runtime.mapError('debts__getDebt', { status: 404 })).toBeNull();
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { errorMapping: { 404: { message: 'x' } } } } });
    expect(await r.mapError('debts__getDebt', { status: 500 })).toBeNull();
    expect(await r.mapError('debts__getDebt', {})).toBeNull();
  });

  test('mapError: a non-object JSONata result becomes the message', async () => {
    const r = new ToolTransformationRuntime({ tools: { debts__getDebt: { errorMapping: { 409: "'Ya existe ' & id" } } } });
    const out = await r.mapError('debts__getDebt', { status: 409, data: { id: 'P1' } });
    expect(out.structuredContent).toEqual({ httpStatus: 409, message: 'Ya existe P1' });
  });
});
