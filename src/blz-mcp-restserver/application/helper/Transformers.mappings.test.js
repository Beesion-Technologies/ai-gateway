// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Characterization of the mapping features (requestMapping, responseMapping, errorMapping,
// inline body schemas): they now run on the engine shared with the gateway (ToolMappings)
// and must behave exactly as before.

const Transformers = require('./Transformers.js');

const swagger = {
  paths: {
    '/debtors/{debtorId}/debts': {
      get: {
        'x-backend-operation': 'listDebts',
        summary: 'List debts',
        parameters: [
          { name: 'debtorId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'X-QueryString', in: 'header', schema: { type: 'string' } },
          { name: 'consumerAppId', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
    '/addresses': {
      post: {
        operationId: 'createAddress',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['address'],
                properties: { address: { type: 'object' }, note: { type: 'string' } },
              },
            },
          },
        },
      },
    },
  },
};

const config = {
  operationId: 'x-backend-operation',
  operations: {
    listDebts: {
      rename: 'debts',
      inputSchema: {
        exclude: ['consumerAppId'],
        parameters: {
          'X-QueryString': {
            expand: {
              status: { type: 'string', enum: ['OPEN', 'PAID'], required: true },
              page: { type: 'integer' },
            },
          },
        },
      },
      requestMapping: {
        headers: { 'X-QueryString': "'status=' & status & ($exists(page) ? '&page=' & page : '')" },
        query: { consumerAppId: "'BEE'", missing: 'nothing' },
      },
      responseMapping: '{ "total": $count(items), "ids": items.id }',
      errorMapping: {
        404: { message: 'Debtor not found.', hint: 'Check the id.' },
        409: "{ 'message': 'Conflict on ' & code, 'ids': items.id }",
        422: "'Invalid: ' & reason",
        500: '$error("boom")',
      },
    },
    createAddress: {
      inputSchema: {
        body: {
          expand: {
            address: {
              type: 'object',
              description: 'Postal address',
              required: true,
              properties: {
                street: { type: 'string', description: 'Street', required: true },
                tags: { type: 'array', items: { type: 'string' } },
                geo: { properties: { lat: { type: 'number' } } },
              },
            },
          },
        },
      },
      requestMapping: { body: { data: { address: 'address' } } },
    },
  },
};

async function compiled() {
  const t = new Transformers();
  await t.compile(swagger, config, 'Svc');
  return t;
}

describe('Transformers mappings', () => {
  test('expanded header + exclude + rename shape the tool', async () => {
    const t = await compiled();
    const tool = t.getTools().tools.find(x => x.name === 'Svc__debts');
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        debtorId: { type: 'string', description: 'debtorId' },
        status: { type: 'string', description: 'status', enum: ['OPEN', 'PAID'] },
        page: { type: 'integer', description: 'page' },
      },
      required: ['debtorId', 'status'],
    });
  });

  test('requestMapping builds headers and query; undefined query values are dropped', async () => {
    const t = await compiled();
    const req = await t.buildRequest('debts', { debtorId: 'D1', status: 'OPEN', page: 2 });
    expect(req.headers).toEqual({ 'X-QueryString': 'status=OPEN&page=2' });
    expect(req.query).toEqual({ consumerAppId: 'BEE' });
    expect(req.path).toBe('/debtors/D1/debts');
    expect(req.body).toBeNull();
  });

  test('an object body mapping is compiled as its JSON', async () => {
    const t = await compiled();
    const req = await t.buildRequest('createAddress', { address: { street: 'Main' } });
    expect(req.body).toEqual({ data: { address: 'address' } });
  });

  test('responseMapping shapes the response; "$" or none returns it as-is', async () => {
    const t = await compiled();
    // JSONata sequences carry extra flags: compare as JSON, which is what reaches the LLM.
    expect(JSON.parse(JSON.stringify(await t.transformResponse('debts', { items: [{ id: 1 }, { id: 2 }] })))).toEqual({ total: 2, ids: [1, 2] });
    expect(await t.transformResponse('createAddress', { ok: true })).toEqual({ ok: true });
  });

  test('errorMapping with a plain object adds httpStatus; unmapped statuses give null', async () => {
    const t = await compiled();
    expect(await t.transformErrorResponse('debts', 404, {})).toEqual({ httpStatus: 404, message: 'Debtor not found.', hint: 'Check the id.' });
    expect(await t.transformErrorResponse('debts', 503, {})).toBeNull();
    expect(await t.transformErrorResponse('createAddress', 404, {})).toBeNull();
  });

  test('errorMapping with a JSONata expression returns what it evaluates to', async () => {
    const t = await compiled();
    expect(await t.transformErrorResponse('debts', 409, { code: 'C1', items: [{ id: 1 }, { id: 2 }] }))
      .toEqual({ httpStatus: 409, message: 'Conflict on C1', ids: [1, 2] });
    // A non-object result becomes the message.
    expect(await t.transformErrorResponse('debts', 422, { reason: 'bad date' }))
      .toEqual({ httpStatus: 422, message: 'Invalid: bad date' });
    // A failing expression gives the raw error back.
    expect(await t.transformErrorResponse('debts', 500, { x: 1 }))
      .toEqual({ httpStatus: 500, rawError: { x: 1 } });
  });

  test('inline body schemas (objects, arrays, nesting, required children)', async () => {
    const t = await compiled();
    const tool = t.getTools().tools.find(x => x.name === 'Svc__createAddress');
    expect(tool.inputSchema.properties.address).toEqual({
      type: 'object',
      description: 'Postal address',
      properties: {
        street: { type: 'string', description: 'Street' },
        tags: { type: 'array', items: { type: 'string' } },
        geo: { type: 'object', properties: { lat: { type: 'number' } } },
      },
      required: ['street'],
    });
    expect(tool.inputSchema.required).toEqual(['address']);
  });
});
