// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Transformers = require('./Transformers.js');

const swagger = {
  paths: {
    '/customer': {
      post: {
        operationId: 'createCustomer',
        summary: 'Create a customer',
        parameters: [{ name: 'dryRun', in: 'query', schema: { type: 'boolean' } }],
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } }
            }
          }
        }
      }
    }
  }
};

describe('Transformers.buildRequest body envelope', () => {
  test('wraps a JSON body in { data } by default', async () => {
    const t = new Transformers();
    await t.compile(swagger, null, 'Svc');
    const request = await t.buildRequest('createCustomer', { id: 4, name: 'Lucia', dryRun: true });
    expect(request.body).toEqual({ data: { id: 4, name: 'Lucia', dryRun: true } });
    expect(request.query).toEqual({ dryRun: true });
  });

  test('sends a plain body without query/header params when bodyEnvelope is false', async () => {
    const t = new Transformers();
    await t.compile(swagger, { bodyEnvelope: false }, 'Svc');
    const request = await t.buildRequest('createCustomer', { id: 4, name: 'Lucia', dryRun: true });
    expect(request.body).toEqual({ id: 4, name: 'Lucia' });
    expect(request.query).toEqual({ dryRun: true });
    expect(request.method.toLowerCase()).toBe('post');
    expect(request.path).toBe('/customer');
  });
});
